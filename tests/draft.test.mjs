import test from "node:test";
import assert from "node:assert/strict";
import { loadTs, fixture } from "./helpers/load.mjs";
import { STREAMDECK, DISK_CACHE, THROTTLED_FETCH, dataDragonStub, champKey } from "./helpers/stubs.mjs";

const { rankBanThreats, parseLaneTier, eligibleBlind, scaleOffset, poolBanThreats, laneBanThreats, BLIND_MIN_GAMES } = await loadTs("src/services/draft-scoring.ts");

const M = (alias, winRateVs, games) => ({ alias, name: alias, winRateVs, games });

test("bans: a feared but almost never met champion ranks behind a common threat", () => {
  const t = rankBanThreats([M("rare_hard", 40, 10), M("common_mild", 46, 1000), M("common_even", 50, 1000), M("common_good", 56, 1000)]);
  assert.deepEqual(t.map((x) => x.alias), ["common_mild", "common_even", "rare_hard"]);
  assert.ok(!t.some((x) => x.alias === "common_good"), "an opponent that does not hurt is never proposed");
});

test("bans: impact is share x harm, share is a percentage of games", () => {
  const [top] = rankBanThreats([M("rare_hard", 40, 10), M("common_mild", 46, 1000), M("common_even", 50, 1000)]);
  assert.ok(Math.abs(top.share - (1000 / 2010) * 100) < 0.01);
  assert.ok(Math.abs(top.impact - (top.share / 100) * top.harm) < 1e-3);
});

test("bans: degenerate inputs", () => {
  assert.deepEqual(rankBanThreats([]), []);
  assert.deepEqual(rankBanThreats([M("a", 50, 100), M("b", 50, 100)]), [], "everyone equal: no ban helps");
  const input = [M("a", 40, 10), M("b", 46, 1000)];
  const snap = JSON.stringify(input);
  rankBanThreats(input);
  assert.equal(JSON.stringify(input), snap, "input is not mutated");
});

test("bans on the recorded Darius matchups propose frequent threats, not 0.1% ones", () => {
  const counters = fixture("counters-darius-top.json").counters
    .filter((x) => x.cid && x.n >= 50)
    .map((x) => ({ alias: String(x.cid), name: String(x.cid), winRateVs: x.vsWr, games: x.n }));
  const bans = rankBanThreats(counters);
  assert.ok(bans.slice(0, 3).every((t) => t.share >= 1), `top 3 shares: ${bans.slice(0, 3).map((t) => t.share)}`);
  assert.ok(bans.every((t, i) => i === 0 || bans[i - 1].impact >= t.impact), "sorted by impact");
  assert.ok(bans.every((t) => t.impact > 0));
  // the old ranking (lowest win rate, 100+ games) lands on rare matchups
  const old = [...counters].filter((x) => x.games >= 100).sort((a, b) => a.winRateVs - b.winRateVs).slice(0, 3);
  const total = counters.reduce((s, x) => s + x.games, 0);
  assert.ok(old.every((x) => (x.games / total) * 100 < 1), "the lowest-win-rate ranking proposes champions seen in under 1% of games");
});

test("tier list: parsed per lane, unknown champions dropped, empty payloads tolerated", () => {
  const champs = fixture("champions.json").champions;
  const byKey = new Map(champs.map((c) => [c.key, { alias: c.id.toLowerCase(), name: c.name }]));
  const resolve = (k) => byKey.get(k) ?? null;
  const rows = parseLaneTier(fixture("tier-middle.json"), "middle", resolve);
  assert.ok(rows.length > 30);
  assert.ok(rows.every((r) => r.alias && r.name && Number.isFinite(r.wr) && Number.isFinite(r.games)));
  assert.ok(eligibleBlind(rows).length >= 10);
  assert.ok(eligibleBlind(rows).every((r) => r.games >= BLIND_MIN_GAMES));
  assert.equal(parseLaneTier({ tier: { 1: { lane: { top: { cid: { 99999: { wr: 50, pr: 1, games: 9999 } } } } } } }, "top", resolve).length, 0);
  assert.equal(parseLaneTier({}, "top", resolve).length, 0);
  assert.equal(parseLaneTier({ tier: { 1: { lane: {} } } }, "top", resolve).length, 0);
});

// ───────────── champion-stats on the same data ─────────────
globalThis.__sd = { store: {}, writes: [], listener: null, logs: [] };
globalThis.__w = {};
const stats = await loadTs("src/services/champion-stats.ts", {
  "@elgato/streamdeck": STREAMDECK,
  "data-dragon": dataDragonStub(),
  "lolalytics-throttle": THROTTLED_FETCH,
  "disk-cache": DISK_CACHE,
  "player-profile": "export const UNKNOWN_CHAMPION_PENALTY = -1;",
  prefs: "export const numPref = (k) => (globalThis.__w ?? {})[k] ?? 1;",
});
globalThis.__fetch = async (url) => {
  if (url.includes("ep=counter") && url.includes("c=darius")) return fixture("counters-darius-top.json");
  if (url.includes("ep=tier") && url.includes("lane=middle")) return fixture("tier-middle.json");
  return null;
};
const cs = new stats.ChampionStats();
const personal = new Map([[champKey("Ahri"), { bonus: 3, comfort: true }]]);

test("ban threats come from the matchup data, ranked by impact", async () => {
  const bans = await cs.getBanThreats("darius", "top");
  assert.ok(bans.length > 10);
  assert.ok(bans.slice(0, 3).every((t) => t.share >= 1));
});

test("a pick score is counter + personal (the team part comes later), with a penalty for never-played champions", async () => {
  globalThis.__w = {};
  const picks = await cs.getBestOverallPick(["darius"], "top", personal);
  assert.ok(picks.length > 10);
  assert.ok(picks.every((p, i) => i === 0 || picks[i - 1].score >= p.score));
  assert.ok(picks.every((p) => Math.abs(p.score - (p.counter + p.synergy + p.personal)) < 0.011));
  assert.ok(picks.filter((p) => p.name !== "Ahri").every((p) => p.personal === -1));
});

test("blind picks rank the lane tier list with the same personal part", async () => {
  globalThis.__w = {};
  const blind = await cs.getBlindPicks("middle", personal);
  assert.ok(blind.length >= 15);
  assert.ok(blind.every((p, i) => i === 0 || blind[i - 1].score >= p.score));
  assert.ok(blind.every((p) => p.details.startsWith("tier ") && Math.abs(p.score - (p.counter + p.synergy + p.personal)) < 0.011));
  const ahri = blind.find((p) => p.name === "Ahri");
  if (ahri) assert.ok(blind.findIndex((p) => p.name === "Ahri") <= [...blind].sort((a, b) => b.counter - a.counter).findIndex((p) => p.name === "Ahri"), "mastery lifts Ahri");
  const calls = (globalThis.__fetchCalls ?? []).length;
  await cs.getBlindPicks("middle", personal);
  assert.equal((globalThis.__fetchCalls ?? []).length, calls, "the second call comes from the cache");
});

test("the personal weight never touches the measured part", async () => {
  const run = async (w) => { globalThis.__w = w; return cs.getBestOverallPick(["darius"], "top", personal); };
  const w1 = await run({ personalWeight: 1 });
  const w0 = await run({ personalWeight: 0 });
  const w2 = await run({ personalWeight: 2 });
  globalThis.__w = {};
  const by = (r) => new Map(r.map((p) => [p.name, p]));
  const [m1, m0, m2] = [by(w1), by(w0), by(w2)];
  assert.ok(w0.every((p) => p.synergy === 0 && p.personal === 0 && Math.abs(p.score - p.counter) < 0.011), "weight 0: the measured win rate alone");
  assert.ok([...m1.keys()].every((n) => Math.abs(m2.get(n).personal - 2 * m1.get(n).personal) < 0.02), "weight 2 doubles it");
  assert.ok([...m1.keys()].every((n) => m0.get(n).counter === m1.get(n).counter && m2.get(n).counter === m1.get(n).counter), "the measured part never depends on the weights");
});

test("your best champion does not enter the list of a lane it is not played in", async () => {
  const rows = await cs.getLanePicks("middle");
  const off = rows.filter((r) => r.games >= BLIND_MIN_GAMES && r.defaultLane !== "middle");
  assert.ok(off.length > 5, "the recorded middle list holds champions of other lanes");
  const mine = new Map(off.map((r) => [r.key, { bonus: 3, comfort: true }]));
  const names = new Set((await cs.getBlindPicks("middle", mine)).map((p) => p.name));
  assert.deepEqual(off.filter((r) => names.has(r.name)).map((r) => r.name), []);
  assert.ok(names.size > 20);
});

test("the same holds against a known opponent", async () => {
  const counters = fixture("counters-darius-top.json").counters.filter((c) => c.n >= 50 && c.defaultLane !== "top");
  assert.ok(counters.length > 5);
  const keys = new Set(counters.map((c) => String(c.cid)));
  const picks = await cs.getBestOverallPick(["darius"], "top", new Map([...keys].map((k) => [k, { bonus: 3, comfort: true }])));
  const byName = new Map(fixture("champions.json").champions.map((c) => [c.name, c.key]));
  assert.deepEqual(picks.filter((p) => keys.has(byName.get(p.name))).map((p) => p.name), []);
  assert.ok(picks.length > 5);
});

test("win rates are given on a scale where 50% is an even game", async () => {
  const raw = fixture("counters-darius-top.json");
  const row = raw.counters.find((c) => c.n >= 1000 && c.defaultLane === "top");
  const seen = (await cs.getCounters("darius", "top")).find((m) => m.games === row.n);
  assert.ok(Math.abs(seen.winRateVs - (row.vsWr - 1.69)) < 0.011, "the page says its average is 51.69");
  const against = (await cs.getBestCounterpicks("darius", "top")).find((m) => m.games === row.n);
  assert.ok(Math.abs(seen.winRateVs + against.winRateVs - 100) < 0.011);
});

test("the lane tier list is on the same scale, and a payload without an average gets the usual one", async () => {
  const rows = await cs.getLanePicks("middle");
  const games = rows.reduce((t, r) => t + r.games, 0);
  const average = rows.reduce((t, r) => t + r.wr * r.games, 0) / games;
  const [first] = await cs.getBlindPicks("middle");
  const drop = rows.find((r) => r.alias === first.alias).wr - first.counter;
  assert.ok(average > 51, "the raw list is not centred on 50");
  assert.ok(Math.abs(drop - (average - 50)) < 0.011);
  assert.ok(Math.abs(scaleOffset(undefined) - 1.67) < 1e-9);
  assert.ok(Math.abs(scaleOffset(0) - 1.67) < 1e-9);
});

test("a pick against an opponent carries the games behind it, a blind one does not", async () => {
  assert.ok((await cs.getBestOverallPick(["darius"], "top")).every((p) => p.games >= 50));
  assert.ok((await cs.getBlindPicks("middle")).every((p) => p.games === undefined));
});

// ── The player's own rank ──
const answer = globalThis.__fetch;
const asked = () => (globalThis.__fetchCalls ?? []).map((u) => new URL(u).searchParams).map((q) => `${q.get("ep")} ${q.get("tier")}`);
const scaled = (json, games, wr = (c) => c.vsWr) => ({ ...json, stats: { avgWr: 42.9 }, counters: json.counters.map((c) => ({ ...c, n: Math.round(c.n * games), vsWr: wr(c) })) });

test("bans come from the player's rank when it has enough games, on its own scale", async () => {
  const raw = fixture("counters-darius-top.json");
  const total = raw.counters.reduce((t, c) => t + c.n, 0);
  let games = 1;
  globalThis.__fetch = (url) => (url.includes("tier=iron") ? scaled(raw, games, (c) => c.vsWr - 8.79) : answer(url));
  const iron = await new stats.ChampionStats().getBanThreats("darius", "top", "iron");
  const usual = await new stats.ChampionStats().getBanThreats("darius", "top");
  assert.ok(Math.abs(iron[0].winRateVs - usual[0].winRateVs) < 0.02, "42.9% on average is an even game in Iron");
  assert.ok(asked().includes("counter iron"));
  games = 4000 / total;
  const thin = await new stats.ChampionStats().getBanThreats("darius", "top", "iron");
  assert.deepEqual(thin.map((t) => [t.alias, t.games]), usual.map((t) => [t.alias, t.games]), "too few games: the usual statistics");
  globalThis.__fetch = answer;
});

test("blind picks of the player's rank; yours stay when that rank hardly plays them", async () => {
  const json = structuredClone(fixture("tier-middle.json"));
  const rows = Object.values(json.tier).flatMap((b) => Object.entries(b.lane.middle.cid));
  const usual = await cs.getBlindPicks("middle");
  const mine = usual[3];
  const mineKey = champKey(mine.name);
  for (const [k, r] of rows) if (k === mineKey || k === champKey(usual[4].name)) r.games = 100;
  globalThis.__fetch = (url) => (url.includes("ep=tier") && url.includes("tier=iron") ? json : answer(url));
  const names = (await new stats.ChampionStats().getBlindPicks("middle", new Map([[mineKey, { bonus: 1, comfort: true }]]), "iron")).map((p) => p.name);
  assert.ok(names.includes(mine.name));
  assert.ok(!names.includes(usual[4].name));
  assert.equal(new Set(names).size, names.length);
  globalThis.__fetch = (url) => (url.includes("tier=iron") ? null : answer(url));
  assert.equal((await new stats.ChampionStats().getBlindPicks("middle", undefined, "iron")).length, usual.length, "no answer for the rank: the usual list");
  globalThis.__fetch = answer;
});

test("bans for several champions: what hurts one and helps the other cancels out", () => {
  const a = [M("x", 40, 100), M("y", 48, 100), M("z", 55, 800)], b = [M("x", 70, 100), M("y", 46, 100), M("z", 50, 800)];
  const bans = poolBanThreats([a, b]);
  assert.equal(rankBanThreats(a)[0].alias, "x");
  assert.equal(bans[0].alias, "y");
  assert.ok(!bans.some((t) => t.alias === "x"));
  assert.equal(bans[0].winRateVs, 47);
  assert.equal(bans[0].share, 10);
  const once = poolBanThreats([[M("q", 40, 100), M("z", 50, 900)], [M("z", 50, 1000)]]).find((t) => t.alias === "q");
  assert.equal(once.share, 5, "met with one champion only: half as often");
  assert.deepEqual(poolBanThreats([]), []);
});

test("bans of a lane: strong and often met, on the even scale", async () => {
  const row = (alias, wr, games) => ({ alias, name: alias, key: alias, wr, pr: 5, games });
  const bans = laneBanThreats([row("strong", 54, 60000), row("rare", 58, 3000), row("some", 55, 10000), row("weak", 50, 100000)]);
  assert.deepEqual(bans.map((t) => t.alias), ["strong", "some"]);
  assert.ok(bans[0].winRateVs < 49 && bans[0].winRateVs > 46);
  assert.ok((await cs.getLaneBans("middle")).length > 3);
  assert.ok((await cs.getPoolBans(["darius"], "top")).length > 3);
});
