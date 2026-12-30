import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";

const { countItems, itemProgress, startedFirst } = await loadTs("src/services/item-progress.ts");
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

test("a used Seeker's Armguard still counts as the part of Zhonya's", () => {
  const Z = { 1058: [[], 1200, 1200], 2420: [[], 500, 1600], 3157: [[1058, 2420], 450, 3250] };
  const info = (id) => Z[id] && { from: Z[id][0], combine: Z[id][1], total: Z[id][2], purchasable: true };
  assert.equal(itemProgress(3157, countItems([{ itemID: 2421 }, { itemID: 1058 }]), 0, info).remaining, 450);
});

test("the item mostly paid for is finished before another one is started", () => {
  const T = { 10: [[], 1300], 11: [[], 900], 12: [[], 1200], 20: [[10, 11], 3000], 30: [[12, 12], 3000], 40: [[12], 2000] };
  const info = (id) => T[id] && { from: T[id][0], combine: T[id][1] - T[id][0].reduce((s, c) => s + T[c][1], 0), total: T[id][1], purchasable: true };
  const order = (build, owned, has = []) => startedFirst(build, countItems(owned.map((itemID) => ({ itemID }))), (id) => has.includes(id), info);
  assert.deepEqual(order([99, 30, 20], [10, 11], [99]), [99, 20, 30], "2200 of 3000 bought");
  assert.deepEqual(order([30, 20], [10]), [30, 20], "1300 of 3000 is not enough");
  assert.deepEqual(order([30, 20], [12, 12, 10, 11]), [30, 20], "already first");
  assert.deepEqual(order([20, 30], [10, 11], [20]), [20, 30], "an owned item is never moved");
});

test("quest boots: hidden once they vanish late enough, or when the quest is surely over", async () => {
  const { QuestBoots } = await loadTs("src/services/item-progress.ts");
  const b = new QuestBoots();
  assert.equal(b.hidden(false, 300), false, "none bought yet");
  assert.equal(b.hidden(true, 310), false);
  assert.equal(b.hidden(false, 320), false, "the purchase was undone");
  assert.equal(b.hidden(false, 500), false, "and is forgotten");
  assert.equal(b.hidden(true, 510), false);
  assert.equal(b.hidden(false, 600), true, "the quest took them");
  assert.equal(b.hidden(true, 1500), false, "in the list: nothing to guess");
  assert.equal(new QuestBoots().hidden(false, 700), false);
  assert.equal(new QuestBoots().hidden(false, 720), true, "nothing seen, but too late to know");
});
