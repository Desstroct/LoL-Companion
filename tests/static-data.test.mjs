import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";

const { staleTag } = await loadTs("src/services/static-data.ts");

test("static data is labelled with its patch once it is three patches behind", () => {
  assert.equal(staleTag("16.20.1", "16.10"), "p16.10");
  assert.equal(staleTag("16.13.1", "16.10"), "p16.10", "exactly three behind");
  assert.equal(staleTag("16.12.1", "16.10"), null, "two behind: still recent");
  assert.equal(staleTag("16.10.1", "16.10"), null);
});

test("a new season is stale whatever the minor numbers say", () => {
  assert.equal(staleTag("17.1.1", "16.10"), "p16.10");
});

test("odd inputs never produce a label", () => {
  assert.equal(staleTag("abc", "16.10"), null);
  assert.equal(staleTag("16.05.1", "16.10"), null, "data newer than the version");
  assert.equal(staleTag("16.20.1", "16.18"), null);
});

test("the patch of the data files is declared in one place", () => {
  assert.match(staleTag("99.99.1"), /^p\d+\.\d+$/);
});
