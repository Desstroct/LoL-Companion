import test from "node:test";
import assert from "node:assert/strict";
import { loadTs, fixture } from "./helpers/load.mjs";
import { itemId } from "./helpers/stubs.mjs";

const { compactPaths, planPath, mergePlan, cachedUniverse, itemPopularity, PATH_MAX_DEPTH } = await loadTs("src/services/item-paths.ts");

const items = fixture("items.json").items;
const isBoots = (id) => !!items[id]?.tags.includes("Boots") && items[id].gold.purchasable && id < 200000;
const classify = (list) => {
  let ap = 0, ad = 0;
  for (const id of list) { const t = items[id]?.tags ?? []; if (t.includes("SpellDamage")) ap++; if (t.includes("Damage")) ad++; }
  return ap > ad ? "ap" : ad > ap ? "ad" : "generic";
};
const ahri = compactPaths(fixture("itemsets.json")["ahri-middle"], isBoots);
const opts = { classify };

test("compactPaths keeps entries of exactly their depth, with boots placement", () => {
  for (let d = 1; d <= PATH_MAX_DEPTH; d++) {
    assert.ok(ahri.steps[d].length > 0, `depth ${d} has entries`);
    assert.ok(ahri.steps[d].every(([s]) => s.split("_").length === d), `depth ${d} entries have ${d} items`);
  }
  assert.equal(ahri.bootsSlot, 2, "Ahri buys boots second");
  assert.equal(ahri.boots[0], itemId("Sorcerer's Shoes"));
  assert.ok(JSON.stringify(ahri).length < 20_000, "compact data stays small enough to cache per champion");
});

test("planPath follows the most played path from nothing", () => {
  const steps = planPath(ahri, [], 5, opts);
  assert.equal(steps.length, 5, "the data supports all five steps");
  assert.equal(steps[0].item, itemId("Malignance"));
  assert.ok(steps[0].share > 0.5, "a clear majority starts with Malignance");
  assert.equal(new Set(steps.map((s) => s.item)).size, 5, "no item twice");
});

test("planPath ignores the purchase order of what is owned", () => {
  const [a, b] = planPath(ahri, [], 2, opts).map((s) => s.item);
  assert.deepEqual(planPath(ahri, [a, b], 3, opts), planPath(ahri, [b, a], 3, opts));
});

test("resuming after two items continues the same path", () => {
  const full = planPath(ahri, [], 5, opts);
  const resumed = planPath(ahri, full.slice(0, 2).map((s) => s.item), 3, opts);
  assert.equal(resumed[0].item, full[2].item);
});

test("nothing is recommended once five items are owned", () => {
  assert.deepEqual(planPath(ahri, [1, 2, 3, 4, 5], 5, opts), []);
});

test("maxNew caps the number of steps", () => {
  assert.ok(planPath(ahri, [], 2, opts).length <= 2);
});

test("a single rare item yields nothing rather than another path's continuation", () => {
  const rare = ahri.steps[1].map(([s, g]) => ({ id: Number(s), g })).sort((a, b) => a.g - b.g)[0];
  assert.deepEqual(planPath(ahri, [rare.id], 3, opts), []);
});

test("with two items, one deviation from the common path is tolerated", () => {
  const rare = ahri.steps[1].map(([s, g]) => ({ id: Number(s), g })).sort((a, b) => a.g - b.g)[0].id;
  const common = Number(ahri.steps[1][0][0]);
  assert.ok(planPath(ahri, [rare, common], 3, opts).length > 0);
});

test("items outside the champion's pool never produce a recommendation", () => {
  assert.deepEqual(planPath(ahri, [999991, 999992], 3, opts), []);
});

test("data thinner than 150 games stops the plan", () => {
  const thin = { steps: { 1: [["10", 60, 30]], 2: [], 3: [], 4: [], 5: [] }, bootsSlot: 0, boots: [] };
  assert.deepEqual(planPath(thin, [], 3, { classify: () => "generic" }), []);
});

test("a less played option replaces the most played one only when its win rate gap beats the noise", () => {
  const mk = (a, b) => ({ steps: { 1: [["10", ...a], ["20", ...b]], 2: [], 3: [], 4: [], 5: [] }, bootsSlot: 0, boots: [] });
  const o = { classify: () => "generic" };
  const first = (data) => planPath(data, [], 1, o)[0].item;
  assert.equal(first(mk([5000, 2500], [4200, 2100])), 10, "no gap");
  assert.equal(first(mk([5000, 2500], [4200, 2110])), 10, "+0.2 point is noise");
  assert.equal(first(mk([5000, 2500], [4200, 2400])), 20, "+7 points is real");
  assert.equal(first(mk([5000, 2500], [1000, 700])), 10, "better win rate but too rare to count");
});

test("the champion's damage type is respected when known", () => {
  // 10 (AD) is more played than 20 (AP); a mage must not be sent down the AD path
  const tags = { 10: ["Damage"], 20: ["SpellDamage"] };
  const data = { steps: { 1: [["10", 5000, 2500], ["20", 4000, 2000]], 2: [], 3: [], 4: [], 5: [] }, bootsSlot: 0, boots: [] };
  const c = (list) => (tags[list[0]]?.includes("SpellDamage") ? "ap" : "ad");
  assert.equal(planPath(data, [], 1, { classify: c, style: "ap" })[0].item, 20);
  assert.equal(planPath(data, [], 1, { classify: c })[0].item, 10);
});

test("mergePlan builds six slots: owned, planned steps, boots at their slot, then the fixed build", () => {
  const isB = (id) => id >= 900 && id < 1000;
  const S = (...xs) => xs.map((item) => ({ item, games: 1000, share: 0.5, wr: 0.5 }));
  const fixed = [1, 900, 2, 3, 4, 5];
  assert.deepEqual(mergePlan(fixed, [], S(11, 12, 13, 14, 15), 900, 2, isB), [11, 900, 12, 13, 14, 15]);
  assert.deepEqual(mergePlan(fixed, [], S(11, 12, 13, 14, 15), 900, 1, isB), [900, 11, 12, 13, 14, 15]);
  assert.deepEqual(mergePlan(fixed, [11], S(12, 13, 14, 15), 900, 2, isB), [11, 900, 12, 13, 14, 15]);
  assert.deepEqual(mergePlan(fixed, [], S(11, 2), 900, 2, isB), [11, 900, 2, 1, 3, 4], "short plan is completed from the fixed build");
  assert.deepEqual(mergePlan(fixed, [11, 900], S(12, 13, 14), 900, 2, isB), [11, 900, 12, 13, 14, 1], "owned boots are not duplicated");
  const r = mergePlan(fixed, [1, 2], S(2, 3, 3, 4), 900, 2, isB);
  assert.equal(r.length, new Set(r).size, "never a duplicate");
  assert.equal(mergePlan(fixed, [11, 12], S(13, 14, 15, 16, 17), 900, 2, isB).length, 6);
});

test("cachedUniverse and itemPopularity describe the champion's item pool", () => {
  assert.ok(cachedUniverse(ahri).has(itemId("Malignance")));
  assert.equal(cachedUniverse(ahri), cachedUniverse(ahri), "computed once per data object");
  const pop = itemPopularity(ahri);
  assert.ok(pop.get(itemId("Malignance")) > pop.get(itemId("Void Staff")), "Malignance is far more played than Void Staff");
});

test("an item comes forward only if players buy it at that point", async () => {
  const { canComeForward } = await loadTs("src/services/item-paths.ts");
  // Swain support, 16.24: 1 = Rylai's, 2 = Zhonya's, 3 = Liandry's, 4 = Spirit Visage
  const data = { bootsSlot: 0, boots: [], steps: { 1: [["1", 19386, 0], ["2", 268, 0]], 2: [["1_2", 14123, 0], ["1_3", 10936, 0], ["1_4", 2412, 0]] } };
  assert.equal(canComeForward(data, [], 2), false, "never the first item");
  assert.equal(canComeForward(data, [1], 2), true);
  assert.equal(canComeForward(data, [1], 4), false, "9%");
  assert.equal(canComeForward(data, [2], 1), false, "nothing known from there");
  assert.equal(canComeForward(undefined, [1], 2), false);
});
