import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { STREAMDECK, THROTTLED_FETCH } from "./helpers/stubs.mjs";

globalThis.__sd = { store: {}, writes: [], listener: null, logs: [] };
const H = await loadTs("src/services/data-health.ts");
const { loadBest, outcomeOf, STATS_TTL } = await loadTs("src/services/lolalytics.ts", { "@elgato/streamdeck": STREAMDECK, "lolalytics-throttle": THROTTLED_FETCH });
const { DiskCache } = await loadTs("src/services/disk-cache.ts", { "@elgato/streamdeck": STREAMDECK });

// ── Which patch the statistics come from ──
const serve = (byPatch) => { globalThis.__fetchCalls = []; globalThis.__fetch = async (url) => byPatch[/patch=([^&]+)/.exec(url)[1]]; };
const best = (id) => loadBest(id, "16.25", "ep=rune&c=ahri&lane=middle", (j) => (j.n ? { data: j.v, games: j.n } : null));

test("a patch with enough games is used alone", async () => {
  serve({ "16.25": { v: "new", n: 5000 }, 30: { v: "old", n: 90000 } });
  assert.equal((await best("a")).data, "new");
  assert.equal(globalThis.__fetchCalls.length, 1);
  assert.equal(outcomeOf("a"), "patch");
});

test("the first days of a patch use the last 30 days, looked at again within hours", async () => {
  serve({ "16.25": { v: "new", n: 300 }, 30: { v: "old", n: 90000 } });
  const b = await best("b");
  assert.equal(b.data, "old");
  assert.equal(outcomeOf("b"), "30d");
  const left = b.timestamp + STATS_TTL - Date.now();
  assert.ok(left > 0 && left < STATS_TTL / 4, "short life");
});

test("a rare pick keeps its larger sample, an unknown one gives nothing", async () => {
  serve({ "16.25": { v: "new", n: 90 }, 30: { v: "old", n: 80 } });
  assert.equal((await best("c")).data, "new");
  serve({ "16.25": { status: 404 }, 30: { status: 404 } });
  assert.equal(await best("d"), null);
  assert.equal(outcomeOf("d"), "failed");
});

// ── The cache during a refresh and an outage ──
test("old data survives a refresh that fails, and is replaced by one that works", async () => {
  const c = new DiskCache(`t-${process.pid}-a.json`, 1000);
  await c.set("ahri:middle:x", 1);
  await c.set("jinx:bottom:x", 2);
  await c.markStale("ahri:");
  assert.equal(await c.get("ahri:middle:x"), undefined, "due for a refresh");
  assert.equal((await c.get("jinx:bottom:x")).data, 2, "the others are not");
  assert.equal(await c.fallback("ahri:middle:x"), 1);
  assert.equal((await c.get("ahri:middle:x")).data, 1, "served without asking again at every poll");
  await c.markStale();
  assert.equal(await c.get("ahri:middle:x"), undefined, "an explicit refresh asks again");
  await c.set("ahri:middle:x", 3);
  assert.equal((await c.get("ahri:middle:x")).data, 3);
  clearTimeout(c.writeTimer);
});

test("expired data is not served as current, but can stand in", async () => {
  const c = new DiskCache(`t-${process.pid}-b.json`, 1000);
  await c.set("k", 1, Date.now() - 5000);
  assert.equal(await c.get("k"), undefined);
  assert.equal(await c.fallback("k"), 1);
  assert.equal(await c.fallback("unknown"), null);
  clearTimeout(c.writeTimer);
});

// ── The verdict ──
const full = { champions: 172, items: 600 };
test("patch check: loaded, stuck, late, unreachable", () => {
  const level = (...a) => H.checkPatch(...a).level;
  assert.equal(level("16.24.1", "16.24.1", full, "16.24"), "ok");
  assert.equal(level("16.24.1", "16.24.1", full, null), "ok", "Community Dragon alone is not a problem");
  assert.equal(level("16.24.1", "16.24.1", full, "16.25"), "warn");
  assert.equal(level("16.10.1", "16.10.1", full, "16.9"), "ok", "16.9 is older than 16.10");
  assert.equal(level("16.25.1", "16.24.1", full, "16.25"), "error");
  assert.equal(level("16.24.1", "16.24.1", { champions: 0, items: 0 }, "16.24"), "error");
  assert.equal(level("16.24.1", "16.24.1", { champions: 0, items: 600 }, "16.24"), "error", "items alone are not enough");
  assert.equal(level(null, "16.24.1", full, "16.24"), "warn");
  assert.equal(H.patchOf("16.24.8469498+branch.releases-16-24"), "16.24");
});

test("a source that answers nonsense is not a working source", () => {
  assert.equal(H.checkStats("x", "patch", true).level, "ok");
  assert.equal(H.checkStats("x", "30d", true).level, "warn");
  assert.equal(H.checkStats("x", "patch", false).level, "error");
  assert.equal(H.checkStats("x", "failed", true).text, "Down, old data kept");
});

test("content checks", () => {
  const rows = (n, wr) => Array.from({ length: n }, () => ({ winRateVs: wr, games: 100 }));
  assert.ok(H.validMatchups(rows(30, 50)));
  assert.ok(!H.validMatchups(rows(3, 50)));
  assert.ok(!H.validMatchups(rows(30, 0)));
  assert.ok(!H.validMatchups([]));
  const b = (o) => H.validBuild({ fullBuild: [1, 2, 3, 4, 5, 6], startingItems: [7], boots: { 1: 1 }, ...o }, (i) => i === 1, (i) => i < 90);
  assert.ok(b({}));
  for (const bad of [{ fullBuild: [2, 3, 4, 5, 6, 8] }, { fullBuild: [1, 2, 3, 4, 5, 99] }, { fullBuild: [1, 2, 3, 4, 5, 5] }, { startingItems: [] }, { boots: {} }, { thin: true }]) assert.ok(!b(bad), JSON.stringify(bad));
  const page = { selectedPerkIds: [1, 2, 3, 4, 5, 6, 7, 8, 9], winRate: 51 };
  assert.ok(H.validRunes([page]));
  assert.ok(!H.validRunes([{ ...page, selectedPerkIds: [1] }]));
  assert.ok(!H.validRunes([]));
});

test("an outage is given up on after two tries", async () => {
  globalThis.__fetchCalls = [];
  globalThis.__fetch = async () => { throw new Error("down"); };
  assert.equal(await best("e"), null);
  assert.equal(globalThis.__fetchCalls.length, 2);
});
