import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DOCKERFILE = resolve(import.meta.dir, "../../deploy/Dockerfile");
const DIR = "/app/licenses/";
// The licences of code inside the image require these to travel with it.
const REQUIRED = ["LICENSE", "THIRD_PARTY_NOTICES.md"];

// Files the final stage COPYs from the build context into DIR.
function shippedLicenceFiles(dockerfile: string): string[] {
  const lines = dockerfile
    .replace(/\\\r?\n/g, " ")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  const finalStage = lines.slice(lines.findLastIndex((l) => /^FROM\s/i.test(l)));
  const shipped: string[] = [];
  for (const line of finalStage) {
    const m = /^COPY\s+(.*)$/i.exec(line);
    if (!m) continue;
    const flags = /^(?:--\S+\s+)*/.exec(m[1])![0];
    if (/--from=/i.test(flags)) continue;
    const body = m[1].slice(flags.length).trim();
    const paths = body.startsWith("[") ? (JSON.parse(body) as string[]) : body.split(/\s+/);
    const dest = paths.pop();
    for (const src of paths.map((p) => p.replace(/^\.\//, ""))) {
      if (dest === DIR || dest === DIR + src) shipped.push(src);
    }
  }
  return shipped;
}

test(`the image's final stage copies ${REQUIRED.join(" and ")} into ${DIR}`, () => {
  const shipped = shippedLicenceFiles(readFileSync(DOCKERFILE, "utf8"));
  expect(REQUIRED.filter((f) => !shipped.includes(f))).toEqual([]);
});
