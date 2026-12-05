// Drives OpenCode's web app in headless Firefox through the Token Splitwise GUI flows.
// A failed check is reported and the run goes on; a step that cannot happen ends it.
import { createRequire } from "node:module";

const { GUI_HOST_REF, GUI_HOST_LOGS, GUI_HOST_C_HANDLE: C, GUI_HOST_D_HANDLE: D, FIREFOX, OPENCODE_PASSWORD, TOKEN_SPLITWISE_API_KEY: KEY } = process.env;
const { firefox, expect } = createRequire(`${GUI_HOST_REF}/packages/app/package.json`)("@playwright/test");
const APP = "http://127.0.0.1:3000";
const SERVE = "http://127.0.0.1:4096";
const STEP_MS = 15_000;
const AUTH = { Authorization: `Basic ${btoa(`opencode:${OPENCODE_PASSWORD}`)}` };

const failures = [];
async function check(what, assertion) {
  try {
    await assertion();
    console.log(`ok   ${what}`);
  } catch (error) {
    failures.push(what);
    console.log(`FAIL ${what}\n${error.message.replace(/^/gm, "     ")}`);
  }
}

const browser = await firefox.launch({ channel: "moz-firefox", executablePath: FIREFOX, headless: true, timeout: 30_000 });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
let navigations = 0;
page.on("framenavigated", (frame) => frame === page.mainFrame() && navigations++);
const loading = new Set();
page.on("request", (r) => r.url().startsWith(APP) && loading.add(r));
for (const done of ["requestfinished", "requestfailed"]) page.on(done, (r) => loading.delete(r));
const dialogs = page.getByRole("dialog");
const dialog = (name) => page.getByRole("dialog", { name, exact: true });
// The seed's pending request from D stays: its decline is cancelled.
const FRIENDS = "Friends · 1 incoming request";

// On a cold cache Vite's optimizer reloads the page each time the app first imports a new
// dependency, and holds that import's request open until then: wait for the app's requests to
// stop, and start over after a reload.
async function goto(path) {
  await page.goto(`${APP}${path}?pw=${OPENCODE_PASSWORD}`, { timeout: 60_000 });
  const deadline = Date.now() + 120_000;
  for (let seen = -1; seen !== navigations; ) {
    seen = navigations;
    await page.waitForFunction(() => window.__guiHost?.plugins.includes("token-splitwise"), null, { timeout: 120_000 });
    for (let quiet = Date.now(); Date.now() - quiet < 2_000 && seen === navigations; await page.waitForTimeout(100)) {
      if (Date.now() > deadline) throw new Error(`the app kept loading: ${[...loading].map((r) => r.url())}`);
      if (loading.size) quiet = Date.now();
    }
  }
}

async function open(name) {
  await dialog(name).waitFor({ timeout: STEP_MS });
  await check(`the "${name}" step shows`, () => expect(dialogs).toHaveCount(1));
  return dialog(name);
}
async function choose(text) {
  await page.keyboard.type(text);
  await dialogs.getByRole("option", { name: new RegExp(`^${text}`) }).first().waitFor({ timeout: STEP_MS });
  await page.keyboard.press("Enter");
}
async function palette(command) {
  await page.keyboard.press("Control+K");
  await expect(dialogs.getByRole("combobox")).toBeFocused({ timeout: STEP_MS });
  await choose(command);
}
async function closed() {
  await expect(dialogs).toHaveCount(0, { timeout: STEP_MS });
}
const focused = (what, locator) => check(`focus is on ${what}`, () => expect(locator).toBeFocused());

async function friendsByPalette() {
  await palette("Friends: requests");
  let step = await open(FRIENDS);
  await focused("the search box of the select", step.getByRole("combobox"));
  await choose("Add a friend");
  step = await open("Add a friend");
  const input = step.getByRole("textbox", { name: "Add a friend" });
  await focused("the prompt's input", input);
  await page.keyboard.type("@nobody_zz");
  await page.keyboard.press("Enter");
  await step.getByText("No user has the handle @nobody_zz.").waitFor({ timeout: STEP_MS });
  await focused("the prompt's input after the server's problem", input);
  await page.keyboard.press("Control+A");
  await page.keyboard.type(`@${C}`);
  await page.keyboard.press("Enter");
  await closed();
  await check("the request-sent toast shows", () => expect(page.getByText(`Friend request sent to @${C}.`)).toBeVisible());

  await palette("Friends: requests");
  await open(FRIENDS);
  await choose("Friends");
  await open("Friends · pick one to remove");
  await focused("the search box of the friend list", dialogs.getByRole("combobox"));
  await page.keyboard.press("Enter");
  step = await open(/^Remove /);
  await focused("Cancel in the remove-friend confirm", step.getByRole("button", { name: "Cancel" }));
  await page.keyboard.press("Escape");
  await closed();
}

async function declineFriendRequestCancelled() {
  await palette("Friends: requests");
  await open(FRIENDS);
  await choose("Friend requests");
  await open("Friend requests");
  await choose(`E2E ${D}`);
  await open(/ wants to be your friend$/);
  await choose("Decline");
  const step = await open(/^Decline .+'s friend request\?$/);
  await focused("Cancel in the decline-friend-request confirm", step.getByRole("button", { name: "Cancel" }));
  await page.keyboard.press("Enter");
  await closed();
}

async function alertText(step) {
  await focused("OK in the alert", step.getByRole("button", { name: "OK" }));
  return step.locator("p").last().innerText();
}

async function splitwiseBalances() {
  await palette("Splitwise: balances");
  await open("Splitwise");
  await choose("Balances");
  const step = await open("Balances");
  const text = await alertText(step);
  await check("the balances alert keeps its line breaks and blank line", () =>
    expect(text).toBe("Total balance: settled up\nYou owe: $0.00\nYou are owed: $0.00\n\nYou are all settled up."),
  );
  await page.keyboard.press("Enter");
  await closed();
}

async function borrowReady() {
  await palette("Borrow: providers");
  await open("Shared with you");
  await page.keyboard.press("Enter");
  await choose("How to use it");
  const step = await open(/ is ready to use$/);
  const text = await alertText(step);
  await check("the ready-to-use alert keeps its line breaks and indents", () =>
    expect(text).toMatch(/\nPick one of these from the model list:\n {2}\S[^\n]*\n {2}\S[^\n]*\nNot listed\?/),
  );
  await page.keyboard.press("Enter");
  await closed();
}

// OpenCode serves these to every client with its password, the desktop window included.
async function apiKeyNotServed() {
  if (!KEY?.startsWith("tsk_")) throw new Error("the seed gave the plugin no API key");
  const lists = {
    "/api/provider": (data) => data?.some?.((p) => p.id === "token-splitwise"),
    "/api/provider/token-splitwise": (data) => data?.id === "token-splitwise",
    "/api/model": (data) => data?.some?.((m) => m.providerID === "token-splitwise"),
  };
  for (const [path, listsOurs] of Object.entries(lists)) {
    const body = async () => {
      const res = await fetch(`${SERVE}${path}`, { headers: AUTH });
      return res.ok ? res.text() : "{}";
    };
    await check(`GET ${path} serves token-splitwise`, () =>
      expect.poll(async () => listsOurs(JSON.parse(await body()).data) === true, { timeout: STEP_MS }).toBe(true),
    );
    await check(`GET ${path} holds the plugin's API key 0 times`, async () => expect((await body()).split(KEY).length - 1).toBe(0));
  }
}

async function friendsBySlash() {
  const { serverKey } = await page.evaluate(() => window.__guiHost);
  const res = await fetch(`${SERVE}/api/session`, {
    method: "POST",
    headers: { ...AUTH, "Content-Type": "application/json" },
    body: "{}",
  });
  if (!res.ok) throw new Error(`create session: HTTP ${res.status}: ${await res.text()}`);
  const { data } = await res.json();
  const key = Buffer.from(serverKey).toString("base64url");
  await goto(`/server/${key}/session/${data.id}`);
  const composer = page.getByRole("textbox", { name: "Prompt" });
  await composer.waitFor({ timeout: 60_000 });
  await composer.click();
  await page.keyboard.type("/friends");
  await page.getByRole("button", { name: /^\/friends Token Splitwise/ }).waitFor({ timeout: STEP_MS });
  await page.keyboard.press("Enter");
  const step = await open(FRIENDS);
  await focused("the search box of the select opened by /friends", step.getByRole("combobox"));
  await page.keyboard.press("Escape");
  await closed();
}

let status = 0;
try {
  await goto("/");
  for (const flow of [apiKeyNotServed, friendsByPalette, declineFriendRequestCancelled, splitwiseBalances, borrowReady, friendsBySlash]) {
    console.log(`--- ${flow.name}`);
    await flow();
  }
} catch (error) {
  status = 1;
  console.log(`FAIL step: ${error.message}`);
  await page.screenshot({ path: `${GUI_HOST_LOGS}/failure.png` }).catch(() => {});
  console.log((await page.locator("body").ariaSnapshot().catch((e) => e.message)).slice(0, 4000));
}
if (errors.length) console.log(`page errors:\n${errors.join("\n")}`);
await browser.close();
if (failures.length) console.log(`${failures.length} check(s) failed: ${failures.join("; ")}`);
process.exit(status || (failures.length ? 1 : 0));
