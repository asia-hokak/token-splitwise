import { expect, test } from "bun:test";
import { firstPage } from "./helpers";

test("a list path keeps its own query when the page limit is added", () => {
  expect(firstPage("/settlements")).toBe("/settlements?limit=100");
  expect(firstPage("/share-requests?direction=outgoing")).toBe("/share-requests?direction=outgoing&limit=100");
});
