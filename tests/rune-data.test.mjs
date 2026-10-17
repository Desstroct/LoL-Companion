import test from "node:test";
import assert from "node:assert/strict";
import { loadTs, fixture } from "./helpers/load.mjs";
import { STREAMDECK, DISK_CACHE, THROTTLED_FETCH, dataDragonStub } from "./helpers/stubs.mjs";

globalThis.__sd = { store: {}, writes: [], listener: null, logs: [] };
const { RuneData } = await loadTs("src/services/rune-data.ts", {
  "@elgato/streamdeck": STREAMDECK,
  "data-dragon": dataDragonStub(),
  "lolalytics-throttle": THROTTLED_FETCH,
  "disk-cache": DISK_CACHE,
});
const payloads = fixture("runes.json");
globalThis.__fetch = async (url) => {
  const m = url.match(/c=([^&]+)&lane=([^&]+)/);
  return payloads[`${m[1]}-${m[2]}`] ?? null;
};
const rd = new RuneData();

test("when both pages cover the same games they are one page", async () => {
  // Jinx: the 'best' set is only each row's top option taken alone, a collage whose win rate was never measured
  const pages = await rd.getRecommendedRunes("jinx", "bottom");
  assert.equal(pages.length, 1);
  assert.equal(pages[0].identical, true);
  assert.ok(pages[0].pickRate >= 95, "the page covers nearly all of the lane's games");
  assert.equal(pages[0].gain, undefined);
  assert.equal(pages[0].edge, undefined);
});

test("a clearly better win rate on a different page is flagged as real", async () => {
  const pages = await rd.getRecommendedRunes("shaco", "jungle");
  assert.equal(pages.length, 2);
  const [common, best] = pages;
  assert.equal(common.source, "most_common");
  assert.equal(best.source, "highest_wr");
  assert.ok(best.gain > 4, `Shaco's best page gains ${best.gain} points`);
  assert.equal(best.edge, "real");
  assert.ok(common.pickRate > best.pickRate, "the common page is the one most people play");
  assert.equal(common.edge, undefined);
});

test("a gain inside the margin of error is flagged as noise", async () => {
  const yasuo = await rd.getRecommendedRunes("yasuo", "middle");
  assert.equal(yasuo.length, 2);
  assert.equal(yasuo[1].edge, "noise");
  assert.ok(yasuo[1].gain < 0.5);
});

test("every page carries its pick rate and nine perks", async () => {
  for (const [c, lane] of [["jinx", "bottom"], ["shaco", "jungle"], ["yasuo", "middle"], ["ahri", "middle"]]) {
    for (const p of await rd.getRecommendedRunes(c, lane)) {
      assert.equal(typeof p.pickRate, "number");
      assert.equal(p.selectedPerkIds.length, 9);
    }
  }
});

test("pages are cached, and an entry cached without pick rates is refetched", async () => {
  await rd.getRecommendedRunes("ahri", "middle");
  const before = (globalThis.__fetchCalls ?? []).length;
  await rd.getRecommendedRunes("ahri", "middle");
  assert.equal((globalThis.__fetchCalls ?? []).length, before, "second call from the cache");

  rd.cache.m.set("shaco:jungle:emerald_plus:16.20", { data: [{ selectedPerkIds: [1], winRate: 50, games: 10, source: "most_common" }], timestamp: Date.now() });
  const again = await rd.getRecommendedRunes("shaco", "jungle");
  assert.ok((globalThis.__fetchCalls ?? []).length > before, "an old entry triggers a refetch");
  assert.equal(typeof again[0].pickRate, "number");
});

test("the runes do not depend on the opponent: there is no opponent parameter", () => {
  assert.ok(rd.getRecommendedRunes.length <= 3, "(championAlias, lane, tier)");
});

test("an unknown champion returns no page rather than throwing", async () => {
  assert.deepEqual(await rd.getRecommendedRunes("doesnotexist", "top"), []);
});
