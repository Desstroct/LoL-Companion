import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { STREAMDECK, DISK_CACHE, THROTTLED_FETCH, dataDragonStub, champKey } from "./helpers/stubs.mjs";

const { parseEffects, effectOf, guessLanes, withTeam, teamEffects } = await loadTs("src/services/team-effects.ts", {
  "@elgato/streamdeck": STREAMDECK, "disk-cache": DISK_CACHE, "lolalytics-throttle": THROTTLED_FETCH, "data-dragon": dataDragonStub,
  prefs: "export const numPref = (k) => (globalThis.__w ?? {})[k] ?? 1;",
});
const K = champKey;
// [key, win rate, d1, d2, pick rate, games]
const row = (name, d2, games = 1e9) => [Number(K(name)), 50, 9, d2, 1, games];
const pick = (name, counter, personal = 0) => ({ alias: name.toLowerCase(), name, counter, synergy: 0, personal, score: counter + personal, details: `ctr ${counter.toFixed(1)}% you +0.0` });

test("an effect is d2, pulled toward zero on small samples, 0 when unknown", () => {
  const t = parseEffects({ jungle: [row("Lee Sin", 2), row("Vi", 2, 1500), row("Zac", 8, 99)] });
  assert.ok(Math.abs(effectOf(t, { key: K("Lee Sin"), lane: "jungle" }) - 2) < 1e-3);
  assert.equal(effectOf(t, { key: K("Vi"), lane: "jungle" }), 1);
  assert.equal(effectOf(t, { key: K("Zac"), lane: "jungle" }), 0, "under 100 games");
  assert.equal(effectOf(t, { key: K("Lee Sin"), lane: "top" }), 0);
  assert.equal(effectOf(null, { key: K("Vi"), lane: "jungle" }), 0);
});

test("lanes: revealed position first, else the main lane outside mine, else left out", () => {
  const shares = new Map([[K("Lux"), { support: 0.55, middle: 0.37, bottom: 0.08 }], [K("Darius"), { top: 0.97, jungle: 0.03 }]]);
  assert.deepEqual(guessLanes([{ key: K("Lux") }], "top", shares), [{ key: K("Lux"), lane: "support" }]);
  assert.deepEqual(guessLanes([{ key: K("Lux") }], "support", shares), [{ key: K("Lux"), lane: "middle" }]);
  assert.deepEqual(guessLanes([{ key: K("Lux"), lane: "middle" }], "top", shares), [{ key: K("Lux"), lane: "middle" }]);
  assert.deepEqual(guessLanes([{ key: K("Darius") }, { key: "0" }], "top", shares), []);
});

test("the team part adds to the score and to the details", () => {
  const p = withTeam(pick("Darius", 51, 1), -1.234);
  assert.deepEqual([p.score, p.synergy, p.counter, p.details], [50.77, -1.23, 51, "ctr 51.0% team -1.2 you +0.0"]);
});

test("refine: enemies are read on the candidate's page, allies on the ally's", async () => {
  const urls = [];
  globalThis.__fetch = async (url) => {
    urls.push(url);
    if (url.includes("ep=build-full&") && url.includes("c=garen&lane=top")) return { enemy: { jungle: [row("Vi", 3)] } };
    if (url.includes("ep=build-full&") && url.includes("c=darius&lane=top")) return { enemy: { jungle: [row("Vi", -1)] } };
    if (url.includes("ep=build-team&") && url.includes("c=lulu&lane=support")) return { team: { top: [row("Darius", 0.5), row("Garen", 0.25)] } };
    return null;
  };
  const picks = [pick("Darius", 52), pick("Garen", 51)];
  const vi = [{ key: K("Vi"), lane: "jungle" }], lulu = [{ key: K("Lulu"), lane: "support" }];
  const out = await teamEffects.refine(picks, "top", vi, lulu);
  assert.deepEqual(out.map((p) => [p.name, p.score]), [["Garen", 54.25], ["Darius", 51.5]]);
  assert.ok(!urls.some((u) => u.includes("c=vi&")), "never from the enemy's page (biased)");

  const n = urls.length;
  globalThis.__w = { synergyWeight: 2 };
  assert.equal((await teamEffects.refine(picks, "top", vi, lulu))[0].synergy, 6.5);
  globalThis.__w = { synergyWeight: 0 };
  assert.equal(await teamEffects.refine(picks, "top", vi, lulu), picks, "weight 0: untouched");
  globalThis.__w = {};
  assert.equal(await teamEffects.refine(picks, "top", [], []), picks, "nobody else picked yet");
  assert.equal(urls.length, n, "served from the cache");
});

test("refine: only the first 12 are fetched, the rest stays behind", async () => {
  let calls = 0;
  globalThis.__fetch = async () => { calls++; return { enemy: { jungle: [row("Vi", -9)] }, n: 50000 }; };
  const picks = Array.from({ length: 14 }, (_, i) => ({ ...pick("Darius", 60 - i), alias: "x" + i }));
  const out = await teamEffects.refine(picks, "middle", [{ key: K("Vi"), lane: "jungle" }], []);
  assert.equal(calls, 12);
  assert.deepEqual(out.slice(12).map((p) => p.alias), ["x12", "x13"]);
});
