import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { STREAMDECK, DISK_CACHE, dataDragonStub, champKey } from "./helpers/stubs.mjs";
import { SDK, surface } from "./helpers/actions.mjs";

const { laneRecordOf, laneInsight } = await loadTs("src/services/lane-record.ts");
const LANES = ["top", "jungle", "middle", "bottom", "support"];
const BLUE = ["Yorick", "Shaco", "Ahri", "Jinx", "Lulu"], RED = ["Mordekaiser", "Lee Sin", "Syndra", "Caitlyn", "Thresh"];
const id = (n) => Number(champKey(n));
const SHARES = new Map([BLUE, RED].flatMap((t) => t.map((n, i) => [champKey(n), { [LANES[i]]: 0.95 }])));
const player = (n, i, teamId) => ({ participantId: i + 1 + (teamId === 200 ? 5 : 0), teamId, championId: id(n), spell1Id: 4, spell2Id: i === 1 ? 11 : 14 });
const players = (blue = BLUE, red = RED) => [...blue.map((n, i) => player(n, i, 100)), ...red.map((n, i) => player(n, i, 200))];
/** gold = 4000 + 100 x participant, farm = 10 x participant, whatever the minute; other minutes are different */
const frames = (minutes = 30) => Array.from({ length: minutes }, (_, m) => ({
  timestamp: m * 60_000 + 250,
  participantFrames: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [10 - i, { participantId: i + 1, minionsKilled: m === 15 ? 10 * (i + 1) : 0, jungleMinionsKilled: m === 15 ? 2 : 0, totalGold: m === 15 ? 4000 + 100 * (i + 1) : 1 }])),
}));

test("your gold and farm at 15:00, and the opponent of your lane", () => {
  assert.deepEqual(laneRecordOf(7, players(), frames(), 1, SHARES), { game: 7, champion: id("Yorick"), lane: "top", foe: id("Mordekaiser"), cs: 12, gold: 4100, foeGold: 4600 });
  assert.equal(laneRecordOf(7, players(), frames(), 10, SHARES).foe, id("Lulu"), "from the other team too");
});

test("nothing for a game over before 15 minutes or an unknown lane", () => {
  assert.equal(laneRecordOf(7, players(), frames(15), 1, SHARES), null);
  assert.equal(laneRecordOf(7, players(), frames(), 1, new Map()), null);
});

test("Smite says who the jungler is, whatever the champion", () => {
  const swapped = players(["Shaco", "Yorick", "Ahri", "Jinx", "Lulu"]); // Yorick has Smite, Shaco does not
  assert.equal(laneRecordOf(7, swapped, frames(), 2, SHARES).lane, "jungle");
  assert.equal(laneRecordOf(7, swapped, frames(), 1, SHARES).lane, "top");
});

test("a doubtful opponent is not named", () => {
  const flex = new Map(SHARES);
  flex.set(champKey("Mordekaiser"), { top: 0.7, middle: 0.3 });
  flex.set(champKey("Syndra"), { top: 0.5, middle: 0.5 }); // 70% Mordekaiser
  const r = laneRecordOf(7, players(), frames(), 1, flex);
  assert.deepEqual([r.foe, r.foeGold, r.cs], [null, null, 12]);
});

const rec = (game, o = {}) => ({ game, champion: 1, lane: "top", foe: 2, cs: 100, gold: 5000, foeGold: 4550, ...o });
const name = (i) => `C${i}`;

test("the lead in gold, and your farm against your own average on that champion and lane", () => {
  const past = [rec(1, { cs: 110 }), rec(2, { cs: 120 }), rec(3, { cs: 130 }), rec(4, { cs: 10, champion: 9 }), rec(5, { cs: 10, lane: "jungle" })];
  const i = laneInsight(rec(6, { foeGold: 4400 }), [...past, rec(6)], name);
  assert.deepEqual(i.key, { head: "GOLD @15", main: "+600g", sub: "100 CS" });
  assert.deepEqual([i.value, i.detail, i.color], ["+600g · C2", "100 CS · your avg 120 (3g)", "#2ECC71"]);
  assert.equal(laneInsight(rec(6), past.slice(1), name).detail, "100 CS · no average yet");
  assert.deepEqual([4800, 5000, 5400].map((foeGold) => laneInsight(rec(6, { foeGold }), [], name).color), ["#AAAAAA", "#AAAAAA", "#AAAAAA"]);
  assert.deepEqual([4500, 5500].map((foeGold) => laneInsight(rec(6, { foeGold }), [], name).color), ["#2ECC71", "#E74C3C"]);
  assert.equal(laneInsight(rec(6, { foe: null, foeGold: null }), [], name).value, "5000 gold");
  assert.match(laneInsight(rec(6, { lane: "support", cs: 12 }), [], name).detail, /^5000 gold/);
});

// ── Coach Insights, whole action ──
const g = globalThis.__coach = {};
const { CoachInsights } = await loadTs("src/actions/coach-insights.ts", {
  "@elgato/streamdeck": SDK, "disk-cache": DISK_CACHE, "data-dragon": dataDragonStub,
  "lcu-connector": "export const lcuConnector = { isConnected: () => true };",
  "game-mode": "export const gameMode = { getPhase: () => globalThis.__coach.phase };",
  "champion-stats": "export const championStats = { getLaneShares: async () => globalThis.__coach.shares };",
  "lcu-api": `export const lcuApi = { get: async (url) => { globalThis.__coach.asked.push(url); return globalThis.__coach.answer(url); } };`,
  "player-profile": `export const playerProfile = { getGames: () => ({ puuid: globalThis.__coach.me, games: globalThis.__coach.games }), getVersion: () => globalThis.__coach.version, isWaitingForGame: () => !!globalThis.__coach.waiting,
  getInsights: () => [{ label: "FORM", value: "5W 5L", detail: "", key: { head: "FORM", main: "5W 5L", sub: "" }, color: "#AAAAAA" }] };`,
});
const played = (n, minutesAgo, win) => ({ id: n, at: Date.now() - minutesAgo * 60_000, duration: 1800, champion: id("Yorick"), win });

test("after a game: the brake, then the lane, then the long view; a new game returns to the first page", async () => {
  Object.assign(g, { me: "A", version: 1, phase: "Lobby", shares: SHARES, asked: [], games: [played(1, 150, true), played(2, 110, false), played(3, 70, false)] });
  g.answer = (url) => (url.includes("timelines") ? { frames: frames() } : { participants: players(), participantIdentities: [{ participantId: 1, player: { puuid: g.me } }] });
  const key = surface("key", "k"), dial = surface("dial", "d");
  globalThis.__actions = [key, dial];
  const coach = new CoachInsights();
  const poll = async () => { await coach.updateAll(); await new Promise((r) => setTimeout(r, 20)); await coach.updateAll(); };
  await poll();
  assert.equal(dial.shown.insight_label, "LAST GAME · GOLD AT 15");
  assert.equal(key.shown.text, "GOLD @15\n-500g\n12 CS");
  assert.equal(dial.shown.page_text, "1/2");
  await coach.onDialRotate({ action: dial, payload: { ticks: 1 } });
  assert.equal(dial.shown.insight_label, "FORM");
  assert.equal(g.asked.length, 6);

  g.games = [...g.games, played(4, 32, false)];
  g.version++;
  await poll();
  assert.equal(dial.shown.insight_label, "TAKE A BREAK");
  assert.equal(dial.shown.insight_value, "3 losses in a row");
  assert.equal(dial.shown.page_text, "1/3");
  assert.equal(g.asked.length, 8, "each game is read once");
  await coach.onDialRotate({ action: dial, payload: { ticks: 1 } });
  assert.equal(dial.shown.insight_detail, "12 CS · your avg 12 (3g)");

  for (const phase of ["ReadyCheck", "ChampSelect", "InProgress", "Reconnect"]) {
    g.phase = phase;
    await coach.updateAll();
    assert.doesNotMatch(dial.all() + key.all(), /BREAK/, "nobody is told to leave a game");
  }
  Object.assign(g, { phase: "EndOfGame", waiting: true });
  await coach.updateAll();
  assert.doesNotMatch(key.all(), /BREAK/, "the game just finished may be a win");
  Object.assign(g, { phase: "Lobby", waiting: false });

  // Another account that was in the same game: nothing of the first one
  Object.assign(g, { me: "B", games: [played(4, 30, true)], version: 9, answer: () => null });
  await coach.updateAll();
  assert.equal(dial.shown.insight_label, "FORM");
  assert.equal(dial.shown.page_text, "1/1");
  await poll();
  assert.equal(dial.shown.insight_label, "FORM");
});

test("a client that stops answering loses nothing: the games are read later", async () => {
  const { laneRecords } = await loadTs("src/services/lane-records.ts", {
    "@elgato/streamdeck": STREAMDECK, "disk-cache": DISK_CACHE, "data-dragon": dataDragonStub,
    "champion-stats": "export const championStats = { getLaneShares: async () => globalThis.__coach.shares };",
    "lcu-api": "export const lcuApi = { get: async (url) => globalThis.__coach.answer(url) };",
  });
  const games = [played(1, 600, true)];
  g.answer = () => null;
  await laneRecords.update("A", games);
  assert.equal(laneRecords.insight("A", games), null);
  g.answer = (url) => (url.includes("timelines") ? { frames: frames() } : { participants: players(), participantIdentities: [{ participantId: 1, player: { puuid: "A" } }] });
  await laneRecords.update("A", games);
  assert.match(laneRecords.insight("A", games).value, /Mordekaiser/);
});
