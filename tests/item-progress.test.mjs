import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";

const { countItems, itemProgress } = await loadTs("src/services/item-progress.ts");
const { detectBuildStyle, minStyleShare } = await loadTs("src/services/build-style.ts");

// target 9 (3000) = 5 (1100: sword + sword + 400) + 6 (1300, a leaf) + 600
const I = {
  1: { from: [], combine: 350, total: 350, purchasable: true },
  5: { from: [1, 1], combine: 400, total: 1100, purchasable: true },
  6: { from: [], combine: 1300, total: 1300, purchasable: true },
  9: { from: [5, 6], combine: 600, total: 3000, purchasable: true },
  1001: { from: [], combine: 300, total: 300, purchasable: true },
  3047: { from: [1001], combine: 900, total: 1200, purchasable: true },
};
const run = (owned, gold, id = 9) => itemProgress(id, countItems(owned.map((itemID) => ({ itemID, count: 1 }))), gold, (x) => I[x] ?? null);

test("owned components are deducted from the price", () => {
  assert.equal(run([], 0).remaining, 3000);
  assert.equal(run([6], 0).remaining, 1700);
  assert.equal(run([5, 6], 0).remaining, 600);
  assert.equal(run([1], 0).remaining, 2650);
});

test("a component is used once: one sword does not pay for two", () => {
  assert.equal(run([1], 0, 5).remaining, 750);
  assert.equal(run([1, 1], 0, 5).remaining, 400);
  assert.equal(itemProgress(5, countItems([{ itemID: 1, count: 2 }]), 0, (x) => I[x]).remaining, 400, "stacked count");
});

test("the component to buy now is the most valuable payable one, at its remaining price", () => {
  assert.deepEqual(run([], 1300).component, { id: 6, cost: 1300 });
  assert.deepEqual(run([], 1100).component, { id: 5, cost: 1100 });
  assert.deepEqual(run([1, 1], 400).component, { id: 5, cost: 400 }, "finishing it counts, not its full price");
  assert.equal(run([], 300).component, null);
});

test("the parts of an owned component are never proposed", () => {
  assert.equal(run([5], 400).component, null, "used to propose a sword already built into it");
});

test("the free boots of Magical Footwear count as Boots", () => {
  assert.equal(run([2422], 0, 3047).remaining, 900);
});

const tags = { 10: ["SpellDamage"], 20: ["Damage"], 21: ["Damage"] }, cost = { 10: 1200, 20: 450, 21: 1100 };
const style = (owned, p, s) => detectBuildStyle(owned.map((itemID) => ({ itemID })), p, s, (i) => tags[i] ?? [], (i) => cost[i] ?? 0);

test("style: real items decide, starters do not, runes are only a guess", () => {
  assert.deepEqual(style([10, 20], 8000, 0), { style: "ap", weak: false }, "Doran's Blade does not cancel an AP item");
  assert.deepEqual(style([20], 8200, 0), { style: "ap", weak: true });
  assert.deepEqual(style([21], 8200, 0), { style: "ad", weak: false });
  assert.deepEqual(style([], 8100, 8400), { style: "ad", weak: true });
  assert.deepEqual(style([], 8300, 8100), { style: null, weak: true });
  assert.ok(minStyleShare(true) > minStyleShare(false));
});
