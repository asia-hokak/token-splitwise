import { expect, test } from "bun:test";
import { join } from "node:path";
import { packagesResolvingOutside } from "../scripts/check-local-packages";

test("workspace packages resolve inside this checkout's src/", async () => {
  expect(await packagesResolvingOutside(join(import.meta.dir, "../.."))).toEqual([]);
});
