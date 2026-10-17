import test from "node:test";
import assert from "node:assert/strict";
import { loadTs, fixture } from "./helpers/load.mjs";
import { itemId } from "./helpers/stubs.mjs";

const { detectNeeds, answers, suggest, placeItem, NEED_TAG } = await loadTs("src/services/situational.ts");
const { compactPaths, cachedUniverse, itemPopularity } = await loadTs("src/services/item-paths.ts");

const items = fixture("items.json").items;
const L = { tagsOf: (id) => items[id]?.tags ?? [], descriptionOf: (id) => items[id]?.description ?? "" };
const isBoots = (id) => !!items[id]?.tags.includes("Boots") && items[id].gold.purchasable && id < 200000;
const jinx = compactPaths(fixture("itemsets.json")["jinx-bottom"], isBoots);
const ahri = compactPaths(fixture("itemsets.json")["ahri-middle"], isBoots);

const lifesteal = [itemId("Bloodthirster")], armor = [itemId("Thornmail")], mr = [itemId("Force of Nature")], none = [itemId("Rabadon's Deathcap")];

test("anti-heal needs two enemies with life steal or spell vamp", () => {
  assert.ok(detectNeeds([lifesteal, lifesteal, none, none, none], L.tagsOf).includes("antiheal"));
  assert.ok(!detectNeeds([lifesteal, none, none, none, none], L.tagsOf).includes("antiheal"), "one healer is not enough");
  assert.ok(!detectNeeds([[...lifesteal, ...lifesteal], none, none, none, none], L.tagsOf).includes("antiheal"), "several items on one enemy count once");
});

test("armor and magic resist stacking need three enemies", () => {
  assert.ok(detectNeeds([armor, armor, armor, none, none], L.tagsOf).includes("armorpen"));
  assert.ok(!detectNeeds([armor, armor, none, none, none], L.tagsOf).includes("armorpen"));
  assert.ok(detectNeeds([mr, mr, mr, none, none], L.tagsOf).includes("magicpen"));
  assert.ok(!detectNeeds([mr, mr, none, none, none], L.tagsOf).includes("magicpen"));
});

test("an enemy team with nothing bought calls for nothing", () => {
  assert.deepEqual(detectNeeds([[], [], [], [], []], L.tagsOf), []);
});

test("anti-heal is recognised from the description, not from a list", () => {
  assert.ok(answers("antiheal", itemId("Mortal Reminder"), L));
  assert.ok(answers("antiheal", itemId("Morellonomicon"), L));
  assert.ok(!answers("antiheal", itemId("Bloodthirster"), L));
});

test("only items from the champion's own pool are suggested", () => {
  const s = suggest(["antiheal"], cachedUniverse(jinx), itemPopularity(jinx), [], "ad", L);
  assert.ok(s, "Jinx has an anti-heal item in her pool");
  assert.ok(cachedUniverse(jinx).has(s.item));
  assert.ok(answers("antiheal", s.item, L));
  assert.equal(suggest(["antiheal"], new Set(), new Map(), [], "ad", L), null, "an empty pool suggests nothing");
});

test("nothing is suggested when an owned item already answers the need", () => {
  const first = suggest(["antiheal"], cachedUniverse(jinx), itemPopularity(jinx), [], "ad", L);
  assert.equal(suggest(["antiheal"], cachedUniverse(jinx), itemPopularity(jinx), [first.item], "ad", L), null);
  // a component that carries Grievous Wounds counts too: the player is already building toward it
  assert.equal(suggest(["antiheal"], cachedUniverse(jinx), itemPopularity(jinx), [itemId("Executioner's Calling")], "ad", L), null);
});

test("a mage gets no armor penetration and a marksman no magic penetration", () => {
  assert.equal(suggest(["armorpen"], cachedUniverse(ahri), itemPopularity(ahri), [], "ap", L), null);
  assert.equal(suggest(["magicpen"], cachedUniverse(jinx), itemPopularity(jinx), [], "ad", L), null);
  const pen = suggest(["armorpen"], cachedUniverse(jinx), itemPopularity(jinx), [], "ad", L);
  assert.ok(pen && answers("armorpen", pen.item, L));
});

test("title tags fit the dial title row", () => {
  assert.ok(Object.values(NEED_TAG).every((t) => t.length <= 7));
});

test("placeItem swaps the last item still to buy, or moves a planned one up", () => {
  const own = (owned) => (id) => owned.includes(id), boots = (id) => id === 900;
  const b = [1, 900, 2, 3, 4, 5];
  assert.deepEqual(placeItem(b, 99, own([]), boots), [1, 900, 2, 3, 4, 99]);
  assert.deepEqual(placeItem(b, 99, own([1]), boots), [1, 900, 2, 3, 4, 99]);
  assert.deepEqual(placeItem(b, 4, own([1]), boots), [1, 900, 4, 2, 3, 5], "an already planned item moves to the next slot");
  assert.equal(placeItem(b, 2, own([1]), boots), null, "already next");
  assert.equal(placeItem(b, 99, own([1, 2, 3, 4]), boots), null, "the next purchase is never the one replaced");
  assert.equal(placeItem(b, 99, own([1, 2, 3, 4, 5]), boots), null, "everything bought");
  assert.ok(placeItem(b, 99, own([]), boots).includes(900), "boots are never touched");
  assert.deepEqual(b, [1, 900, 2, 3, 4, 5], "the source build is not mutated");
});
