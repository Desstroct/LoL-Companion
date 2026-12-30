import test from "node:test";
import assert from "node:assert/strict";
import { loadTs, fixture } from "./helpers/load.mjs";
import { itemId } from "./helpers/stubs.mjs";

const { detectNeeds, answers, suggest, placeItem, needAdvice, NEED_TAG } = await loadTs("src/services/situational.ts");
const { compactPaths, itemPopularity } = await loadTs("src/services/item-paths.ts");

const items = fixture("items.json").items;
const L = {
  tagsOf: (id) => items[id]?.tags ?? [],
  descriptionOf: (id) => items[id]?.description ?? "",
  costOf: (id) => items[id]?.gold.total ?? 0,
};
const isBoots = (id) => !!items[id]?.tags.includes("Boots") && items[id].gold.purchasable && id < 200000;
const jinx = itemPopularity(compactPaths(fixture("itemsets.json")["jinx-bottom"], isBoots));
const ahri = itemPopularity(compactPaths(fixture("itemsets.json")["ahri-middle"], isBoots));

const lifesteal = [itemId("Bloodthirster")], armor = [itemId("Thornmail")], mr = [itemId("Force of Nature")];
const foe = (name, o = {}) => ({ name, champId: name, items: [], kills: 0, deaths: 0, damage: null, ...o });
const needsOf = (...enemies) => detectNeeds(enemies, L).map((n) => n.need);
const N = (need) => [{ need, who: ["X"] }];

test("anti-heal: two finished healing items call for it, one does not", () => {
  assert.deepEqual(needsOf(foe("A", { items: lifesteal }), foe("B", { items: lifesteal })), ["antiheal"]);
  assert.deepEqual(needsOf(foe("A", { items: lifesteal }), foe("B")), []);
  assert.deepEqual(needsOf(foe("A", { items: [...lifesteal, ...lifesteal] })), [], "several items on one enemy count once");
});

test("anti-heal: starters, boots and components are no signal (alert at minute 1 in real games)", () => {
  const doran = [itemId("Doran's Blade")], greaves = [itemId("Gluttonous Greaves")];
  assert.ok(L.tagsOf(doran[0]).includes("LifeSteal") && L.tagsOf(greaves[0]).includes("LifeSteal"), "both carry the tag");
  assert.deepEqual(needsOf(foe("A", { items: doran }), foe("B", { items: doran }), foe("C", { items: greaves })), []);
});

test("anti-heal: healing champions count, more when fed, and are named main one first", () => {
  assert.deepEqual(needsOf(foe("Soraka")), ["antiheal"], "her whole kit is healing");
  assert.deepEqual(needsOf(foe("Aatrox")), []);
  assert.deepEqual(needsOf(foe("Aatrox"), foe("Vladimir")), ["antiheal"]);
  assert.deepEqual(needsOf(foe("Aatrox", { kills: 3 })), ["antiheal"]);
  assert.deepEqual(needsOf(foe("Darius", { kills: 3 })), [], "being fed is not healing");
  assert.deepEqual(detectNeeds([foe("Aatrox"), foe("Soraka")], L)[0].who, ["Soraka", "Aatrox"]);
});

test("one enemy far ahead calls for the resistance to their damage", () => {
  assert.deepEqual(detectNeeds([foe("Zed", { kills: 5, deaths: 1, damage: "ad" }), foe("Lux", { kills: 2 })], L), [{ need: "armor", who: ["Zed"] }]);
  assert.deepEqual(needsOf(foe("Syndra", { kills: 7, deaths: 1, damage: "ap" })), ["mr"]);
  assert.deepEqual(needsOf(foe("Syndra", { kills: 7, deaths: 4, damage: "ap" })), [], "a 3 lead is not enough");
  assert.deepEqual(needsOf(foe("Shen", { kills: 7, damage: null })), [], "unknown damage type: say nothing");
});

test("penetration needs three enemies with a finished resistance item", () => {
  const a = foe("A", { items: armor }), m = foe("A", { items: mr }), cheap = { ...L, costOf: () => 800 };
  assert.deepEqual(needsOf(a, a, a), ["armorpen"]);
  assert.deepEqual(needsOf(a, a), []);
  assert.deepEqual(detectNeeds([a, a, a], cheap), [], "components are not stacking");
  assert.deepEqual(needsOf(m, m, m), ["magicpen"]);
  assert.deepEqual(needsOf(foe("A"), foe("B")), [], "nothing bought");
});

test("anti-heal is read from both wordings used by Data Dragon", () => {
  assert.ok(answers("antiheal", itemId("Mortal Reminder"), L));
  assert.ok(answers("antiheal", itemId("Morellonomicon"), L));
  assert.ok(!answers("antiheal", itemId("Bloodthirster"), L));
  // Thornmail and Chempunk Chainsword since 16.24
  const thorn = { ...L, descriptionOf: () => "apply 40% <keyword>Wounds</keyword> for 3 seconds" };
  assert.ok(answers("antiheal", itemId("Thornmail"), thorn));
});

test("lethality and flat penetration do not answer stacked resistances", () => {
  const says = (text) => ({ ...L, descriptionOf: () => text });
  assert.ok(answers("armorpen", 1, says("<attention>35%</attention> Armor Penetration<br>")));
  assert.ok(answers("armorpen", 1, says("reduces the target's <scaleArmor>Armor</scaleArmor> by 6%")));
  assert.ok(!answers("armorpen", 1, says("<attention>18</attention> Lethality")));
  assert.ok(answers("magicpen", 1, says("<attention>40%</attention> Magic Penetration")));
  assert.ok(!answers("magicpen", 1, says("<attention>15</attention> Magic Penetration")));
  assert.ok(!answers("magicpen", 1, says("<attention>35%</attention> Armor Penetration")));
});

test("only items really played on the champion are suggested", () => {
  const s = suggest(N("antiheal"), jinx, [], "ad", L);
  assert.ok(s && answers("antiheal", s.item, L) && jinx.has(s.item));
  assert.equal(suggest(N("antiheal"), new Map(), [], "ad", L), null, "an empty pool suggests nothing");
  const mortal = itemId("Mortal Reminder"), main = itemId("Bloodthirster");
  assert.equal(suggest(N("antiheal"), new Map([[main, 10000], [mortal, 90]]), [], "ad", L), null, "under 1% of the main item");
  assert.equal(suggest(N("antiheal"), new Map([[main, 10000], [mortal, 110]]), [], "ad", L).item, mortal);
});

test("a need without an answer leaves room for the next one", () => {
  const zed = { need: "armor", who: ["Zed"] };
  const s = suggest([{ need: "antiheal", who: ["Soraka"] }, zed], new Map([[itemId("Thornmail"), 100]]), [], null, { ...L, descriptionOf: () => "" });
  assert.deepEqual(s, { ...zed, item: itemId("Thornmail") });
});

test("nothing is suggested when an owned item already answers the need", () => {
  const first = suggest(N("antiheal"), jinx, [], "ad", L);
  assert.equal(suggest(N("antiheal"), jinx, [first.item], "ad", L), null);
  // a component that carries Grievous Wounds counts too: the player is already building toward it
  assert.equal(suggest(N("antiheal"), jinx, [itemId("Executioner's Calling")], "ad", L), null);
});

test("a mage gets no armor penetration and a marksman no magic penetration", () => {
  assert.equal(suggest(N("armorpen"), ahri, [], "ap", L), null);
  assert.equal(suggest(N("magicpen"), jinx, [], "ad", L), null);
  const pen = suggest(N("armorpen"), jinx, [], "ad", L);
  assert.ok(pen && answers("armorpen", pen.item, L));
});

test("the advice names the enemies that fit", () => {
  assert.equal(needAdvice({ need: "antiheal", who: ["Soraka", "Fiddlesticks"] }), "Anti-heal: Soraka");
  assert.equal(needAdvice({ need: "mr", who: ["Syndra"] }), "MR: Syndra");
  assert.equal(needAdvice({ need: "mr", who: ["Syndra"] }, 0), "MR");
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
