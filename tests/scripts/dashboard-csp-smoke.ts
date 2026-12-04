// Each route is reached by its navigation link, named like its page heading.
const ROUTES = [
  { path: "/borrow", name: "Borrow" },
  { path: "/lend", name: "Lend" },
  { path: "/splitwise", name: "Splitwise" },
  { path: "/notifications", name: "Notifications" },
  { path: "/settings", name: "Settings" },
];

async function dialogAndToast(page: Page) {
  const group = `CSP smoke ${randomHex(4)}`;
  await visit(page, { path: "/settings", name: "Settings" });
  await page.click("tab", "Groups");
  await page.click("button", "Create group");
  await page.find("dialog", "Create group");
  await page.click("textbox", "Name");
  await page.type(group);
  await page.click("button", "Create group");
  const toast = `Created ${group}.`;
  await page.waitFor(`(${IN_VIEWPORT})(${FIND}("text", ${JSON.stringify(toast)}))`, `the toast "${toast}" on screen`);
}

// The first Tab on a fresh load lands on the skip link, which must then be painted, not just focused.
async function skipLink(page: Page) {
  await page.goto("/borrow");
  await page.find("heading", "Borrow");
  await page.type("\uE004");
  await page.waitFor(
    `(() => {
      const a = document.activeElement;
      if (a?.textContent.trim() !== "Skip to main content") return false;
      const r = a.getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === a;
    })()`,
    "the focused skip link on screen",
  );
}

async function visit(page: Page, { path, name }: { path: string; name: string }) {
  await page.click("link", name);
  await page.find("heading", name);
  await page.waitFor(`location.pathname === ${JSON.stringify(path)}`, `the path ${path}`);
}

const STEP_TIMEOUT_MS = 15_000;
const RUN_TIMEOUT_MS = 240_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

// Roles approximated from the DOM; elements hidden from assistive tech (behind a modal) never match.
const FIND = `((role, name) => {
  const selectors = {
    button: "button,[role=button]",
    dialog: "[role=dialog],[role=alertdialog]",
    heading: "h1,h2,h3,h4,h5,h6,[role=heading]",
    link: "a[href],[role=link]",
    tab: "[role=tab]",
    textbox: "input,textarea,[role=textbox]",
    text: "body *",
  };
  const text = (el) => (el?.textContent ?? "").replace(/\\s+/g, " ").trim();
  const nameOf = (el) => {
    if (role === "text") return text(el);
    const label = el.getAttribute("aria-label");
    if (label) return label.trim();
    const ids = el.getAttribute("aria-labelledby");
    if (ids) return ids.split(/\\s+/).map((id) => text(document.getElementById(id))).join(" ");
    if (el.labels?.length) return text(el.labels[0]);
    return text(el);
  };
  const usable = (el) => el.getClientRects().length > 0 && !el.closest('[aria-hidden="true"],[inert]');
  return [...document.querySelectorAll(selectors[role])].findLast((el) => usable(el) && nameOf(el) === name) ?? null;
})`;
const IN_VIEWPORT = `((el) => {
  const r = el?.getBoundingClientRect();
  return !!r && r.width > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth;
})`;

type Role = "button" | "dialog" | "heading" | "link" | "tab" | "textbox" | "text";
type Message = { id?: number; type?: string; method?: string; params?: any; result?: any; error?: string; message?: string };

const base = process.env.TS_E2E_BASE_URL;
const port = process.env.FIREFOX_BIDI_PORT;
if (!base || !port) throw new Error("run through tests/scripts/dashboard-csp-smoke.sh");

const started = Date.now();
let violations = 0;
const requests = new Map<string, number>();
let currentStep = "start";

function randomHex(bytes: number) {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");
}

function violation(kind: string, detail: string) {
  violations++;
  console.log(`VIOLATION [${currentStep}] ${kind}: ${detail}`);
}

function onEvent(method: string, params: any) {
  switch (method) {
    case "script.message":
      if (params.channel === "csp") violation("CSP violation", String(params.data.value));
      break;
    case "log.entryAdded":
      if (params.level === "error") violation("console error", params.text);
      break;
    case "network.beforeRequestSent": {
      const url = new URL(params.request.url);
      const origin = `${url.protocol}//${url.host}`;
      requests.set(origin, (requests.get(origin) ?? 0) + 1);
      if (!LOOPBACK_HOSTS.has(url.hostname)) violation("non-loopback request", params.request.url);
      break;
    }
  }
}

class Bidi {
  #ws: WebSocket;
  #id = 0;
  #pending = new Map<number, (m: Message) => void>();

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.onmessage = (e) => {
      const m: Message = JSON.parse(String(e.data));
      if (m.id !== undefined) {
        this.#pending.get(m.id)?.(m);
        this.#pending.delete(m.id);
      } else if (m.method) {
        onEvent(m.method, m.params);
      }
    };
  }

  static async connect(url: string) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`cannot connect to ${url}`));
    });
    return new Bidi(ws);
  }

  send(method: string, params: object): Promise<any> {
    const id = ++this.#id;
    this.#ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.#pending.set(id, (m) =>
        m.type === "error" ? reject(new Error(`${method}: ${m.error}: ${m.message}`)) : resolve(m.result),
      );
    });
  }
}

class Page {
  constructor(
    private bidi: Bidi,
    private context: string,
  ) {}

  async goto(path: string) {
    await this.bidi.send("browsingContext.navigate", { context: this.context, url: `${base}${path}`, wait: "complete" });
  }

  async eval(expression: string): Promise<any> {
    const r = await this.bidi.send("script.evaluate", {
      target: { context: this.context },
      expression,
      awaitPromise: true,
      resultOwnership: "root",
    });
    if (r.type === "exception") throw new Error(`${r.exceptionDetails.text} in ${expression.slice(0, 80)}`);
    return r.result;
  }

  async waitFor(expression: string, what: string): Promise<any> {
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    for (;;) {
      const r = await this.eval(expression);
      if (r.type === "node" || r.value === true) return r;
      if (Date.now() > deadline) {
        const page = await this.eval(`location.pathname + " | " + document.body.innerText.replace(/\\s+/g, " ").slice(0, 400)`);
        throw new Error(`timed out waiting for ${what}; page: ${page.value}`);
      }
      await Bun.sleep(100);
    }
  }

  find(role: Role, name: string) {
    return this.waitFor(`${FIND}(${JSON.stringify(role)}, ${JSON.stringify(name)})`, `${role} "${name}"`);
  }

  async click(role: Role, name: string) {
    const { sharedId } = await this.find(role, name);
    await this.bidi.send("script.callFunction", {
      target: { context: this.context },
      functionDeclaration: "(el) => el.scrollIntoView({ block: 'center' })",
      arguments: [{ sharedId }],
      awaitPromise: false,
    });
    await this.actions({
      type: "pointer",
      id: "mouse",
      actions: [
        { type: "pointerMove", x: 0, y: 0, origin: { type: "element", element: { sharedId } } },
        { type: "pointerDown", button: 0 },
        { type: "pointerUp", button: 0 },
      ],
    });
  }

  async type(text: string) {
    await this.actions({
      type: "key",
      id: "keyboard",
      actions: [...text].flatMap((value) => [
        { type: "keyDown", value },
        { type: "keyUp", value },
      ]),
    });
  }

  private async actions(source: object) {
    await this.bidi.send("input.performActions", { context: this.context, actions: [source] });
    await this.bidi.send("input.releaseActions", { context: this.context });
  }
}

let stepCount = 0;
async function step(name: string, run: () => Promise<unknown>) {
  currentStep = name;
  const t = Date.now();
  await run();
  stepCount++;
  console.log(`ok ${name} (${Date.now() - t} ms)`);
}

async function register() {
  const handle = `csp_${randomHex(6)}`;
  const password = `pw-${crypto.randomUUID()}`;
  const res = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle, display_name: "CSP Smoke", password, session_mode: "bearer" }),
    signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
  });
  if (res.status !== 201) throw new Error(`register: ${res.status} ${await res.text()}`);
  return { handle, password };
}

function report(failure?: unknown) {
  console.log("requests by origin:");
  for (const [origin, n] of requests) console.log(`  ${origin} ${n}`);
  if (failure) console.log(`FAILED step "${currentStep}": ${failure instanceof Error ? failure.message : failure}`);
  const ok = !failure && violations === 0;
  console.log(
    `csp-smoke: ${ok ? "PASS" : "FAIL"}, ${stepCount} steps, ${violations} violations, ${((Date.now() - started) / 1000).toFixed(1)} s`,
  );
  process.exit(ok ? 0 : 1);
}

setTimeout(() => report(new Error(`the run took over ${RUN_TIMEOUT_MS / 1000} s`)), RUN_TIMEOUT_MS);

try {
  const user = await register();
  const bidi = await Bidi.connect(`ws://127.0.0.1:${port}/session`);
  await bidi.send("session.new", { capabilities: {} });
  await bidi.send("session.subscribe", { events: ["log.entryAdded", "network.beforeRequestSent", "script.message"] });
  await bidi.send("script.addPreloadScript", {
    functionDeclaration: `(channel) => document.addEventListener("securitypolicyviolation", (e) =>
      channel(\`\${e.effectiveDirective} blocked \${e.blockedURI || "inline"} at \${e.sourceFile}:\${e.lineNumber}\${e.sample ? \` ("\${e.sample}")\` : ""}\`))`,
    arguments: [{ type: "channel", value: { channel: "csp" } }],
  });
  // A tab of our own: headless Firefox never gives its first tab focus, so :focus would match nothing there.
  const { context } = await bidi.send("browsingContext.create", { type: "tab" });
  await bidi.send("browsingContext.activate", { context });
  const page = new Page(bidi, context);
  await bidi.send("browsingContext.setViewport", { context, viewport: { width: 1280, height: 900 } });

  await step("load / and see the sign-in form", async () => {
    await page.goto("/");
    await page.find("heading", "Sign in");
  });
  await step("sign in", async () => {
    await page.click("textbox", "Handle");
    await page.type(user.handle);
    await page.click("textbox", "Password");
    await page.type(user.password);
    await page.click("button", "Sign in");
    await page.waitFor(`location.pathname !== "/sign-in"`, "the app to leave /sign-in");
  });
  for (const route of ROUTES) await step(`visit ${route.path}`, () => visit(page, route));
  await step("open a dialog and see a toast", () => dialogAndToast(page));
  await step("Tab once and see the skip link", () => skipLink(page));
  currentStep = "after the last step";
  await Bun.sleep(500);
  report();
} catch (error) {
  report(error);
}
