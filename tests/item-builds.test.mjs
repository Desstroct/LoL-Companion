import test from "node:test";
import assert from "node:assert/strict";
import { loadTs, fixture } from "./helpers/load.mjs";
import { STREAMDECK, DISK_CACHE, THROTTLED_FETCH, dataDragonStub } from "./helpers/stubs.mjs";

globalThis.__sd = { store: {}, writes: [], listener: null, logs: [] };
const { ItemBuilds } = await loadTs("src/services/item-builds.ts", {
  "@elgato/streamdeck": STREAMDECK,
  "data-dragon": dataDragonStub(),
  "lolalytics-throttle": THROTTLED_FETCH,
  "disk-cache": DISK_CACHE,
});
const items = fixture("items.json").items;
const sets = fixture("itemsets.json");
const isBoots = (id) => !!items[id]?.tags.includes("Boots") && items[id].gold.purchasable && id < 200000;

// Regression guard. In August a 'boots rework' change deleted every boots item from the builds and left
// them one item short, because the check was made on a truncated Data Dragon response. A build must
// always be six known items with exactly one pair of boots, whatever the champion.
for (const [key, lane, style] of [["ahri-middle", "middle", undefined], ["ahri-middle", "middle", "ap"], ["jinx-bottom", "bottom", undefined], ["jinx-bottom", "bottom", "ad"], ["darius-top", "top", undefined]]) {
  test(`${key}${style ? ` (${style})` : ""}: six known items, exactly one boots item, no duplicate`, () => {
    const build = new ItemBuilds().extractBuild(sets[key], style, lane);
    assert.ok(build, "a build is produced");
    assert.equal(build.fullBuild.length, 6);
    assert.equal(new Set(build.fullBuild).size, 6, "no duplicate");
    assert.ok(build.fullBuild.every((id) => items[id]), "every item is known to Data Dragon");
    assert.equal(build.fullBuild.filter(isBoots).length, 1, "exactly one boots item");
    assert.ok(build.startingItems.length > 0);
  });
}

test("a build carries compact path data for the conditional planner", () => {
  const build = new ItemBuilds().extractBuild(sets["ahri-middle"], undefined, "middle");
  assert.ok(build.paths);
  assert.equal(build.paths.bootsSlot, 2);
  assert.ok(JSON.stringify(build.paths).length < 20_000);
});

test("the AP and AD styles pick builds of that damage type for a champion that has both", () => {
  const ib = new ItemBuilds();
  const kind = (b) => {
    let ap = 0, ad = 0;
    for (const id of b.fullBuild) { const t = items[id].tags; if (t.includes("SpellDamage")) ap++; if (t.includes("Damage")) ad++; }
    return ap > ad ? "ap" : ad > ap ? "ad" : "generic";
  };
  assert.notEqual(kind(ib.extractBuild(sets["ahri-middle"], "ap", "middle")), "ad");
  assert.notEqual(kind(ib.extractBuild(sets["jinx-bottom"], "ad", "bottom")), "ap");
});

test("getBuild fetches once, caches, and refetches an entry cached without path data", async () => {
  globalThis.__fetch = async () => ({ itemSets: sets["ahri-middle"] });
  const ib = new ItemBuilds();
  const first = await ib.getBuild("ahri", "middle");
  assert.equal(first.fullBuild.length, 6);
  assert.ok(first.paths);
  const calls = (globalThis.__fetchCalls ?? []).length;
  await ib.getBuild("ahri", "middle");
  assert.equal((globalThis.__fetchCalls ?? []).length, calls, "second call from the cache");

  ib.cache.m.set([...ib.cache.m.keys()].find((k) => k.startsWith("ahri:middle:")), { data: { startingItems: [1056], fullBuild: [1, 2, 3, 4, 5, 6] }, timestamp: Date.now() });
  const again = await ib.getBuild("ahri", "middle");
  assert.ok(again.paths, "an old entry without paths is replaced");
  assert.ok((globalThis.__fetchCalls ?? []).length > calls);
});

test("with no boots-inclusive data at all, a boots item is still added (the fallback path)", () => {
  // The recorded compositions always contain boots, so without this the fallback that guarantees them
  // was never exercised: remove every boots-inclusive set and the build must still get one pair.
  const noBoots = Object.fromEntries(Object.entries(sets["ahri-middle"]).filter(([k]) => !k.startsWith("itemBootSet")));
  const build = new ItemBuilds().extractBuild(noBoots, undefined, "middle");
  assert.ok(build, "a build is still produced");
  assert.equal(build.fullBuild.length, 6);
  assert.equal(build.fullBuild.filter(isBoots).length, 1, "exactly one boots item, added as the fallback");
  assert.equal(new Set(build.fullBuild).size, 6);
});

test("boots are never duplicated when the data already holds two kinds", () => {
  const doubled = JSON.parse(JSON.stringify(sets["jinx-bottom"]));
  const firstBoots = Number(Object.keys(items).find((id) => isBoots(Number(id)) && Number(id) !== 1001));
  // append a second boots item to the most played 6-item composition
  const top = doubled.itemBootSet6.sort((a, b) => b[1] - a[1])[0];
  top[0] = `${top[0]}_${firstBoots}`;
  const build = new ItemBuilds().extractBuild(doubled, undefined, "bottom");
  assert.equal(build.fullBuild.filter(isBoots).length, 1);
});

const withExtras = (key, extra) => async (url) => url.includes("ep=build-full")
  ? { startSet: [["1054_2003", 51, 50, 9000]], ...extra }
  : { itemSets: sets[key] };

test("getBuild uses the real starting items and the champion's usual boots", async () => {
  const usual = 3111;
  globalThis.__fetch = withExtras("jinx-bottom", { boots: [[usual, 50, 90, 9000], [3006, 60, 10, 1000]] });
  const b = await new ItemBuilds().getBuild("jinx", "bottom");
  assert.deepEqual(b.startingItems, [1054, 2003]);
  assert.deepEqual(b.fullBuild.filter(isBoots), [usual]);
  assert.equal(b.fullBuild.length, 6);
  assert.equal(b.boots[usual], 0.9);
});

test("a style the champion does not play is refused, whatever suggested it", async () => {
  globalThis.__fetch = withExtras("ahri-middle", {});
  const ib = new ItemBuilds();
  assert.equal((await ib.getBuild("ahri", "middle", "ad", true)).style, null, "AD Ahri from her runes");
  assert.equal((await ib.getBuild("ahri", "middle", "ap", true)).style, "ap");
});

test("the quest item of a support is not in the build, whatever its share", async () => {
  // Bloodsong bought first in every game, as the statistics show it for supports
  const withQuest = Object.fromEntries(Object.entries(sets["ahri-middle"]).map(([k, rows]) => {
    const [, kind, n] = /^(\D+)(\d)$/.exec(k);
    return [`${kind}${Number(n) + 1}`, rows.map(([ids, g, w]) => [`3877_${ids}`, g, w])];
  }));
  globalThis.__fetch = async () => ({ itemSets: { ...withQuest, itemSet1: [["3877", 90000, 45000]] } });
  const build = await new ItemBuilds().getBuild("senna", "support");
  assert.ok(build.fullBuild.length >= 5);
  assert.ok(!build.fullBuild.includes(3877));
  assert.ok(!Object.values(build.paths.steps).flat().some(([ids]) => ids.includes("3877")));
});
