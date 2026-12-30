import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { DISK_CACHE, STREAMDECK, THROTTLED_FETCH, champKey, dataDragonStub } from "./helpers/stubs.mjs";

const { toLane, championLane, decideLane, LaneMemory, LaneLog, laneMemory } = globalThis.__myLane = await loadTs("src/services/my-lane.ts");
const JINX = { bottom: 0.99, middle: 0.01 }, LUX = { support: 0.55, middle: 0.37, bottom: 0.08 };
const of = (hints) => { const d = decideLane(hints); return d && `${d.lane} ${d.source}${d.sure ? "" : "?"}`; };

test("every known position name, and nothing invented for the others", () => {
  assert.deepEqual(["top", "jungle", "middle", "bottom", "utility"].map(toLane), ["top", "jungle", "middle", "bottom", "support"]);
  assert.deepEqual(["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"].map(toLane), ["top", "jungle", "middle", "bottom", "support"]);
  for (const x of ["", "NONE", "auto", "Invalid", "constructor", undefined, null]) assert.equal(toLane(x), null, String(x));
});

test("order: this game, the champ select, the settings, the champion", () => {
  const all = { assigned: "bottom", remembered: "support", setting: "middle", shares: LUX };
  assert.equal(of(all), "bottom assigned");
  assert.equal(of({ ...all, assigned: "NONE" }), "support remembered");
  assert.equal(of({ ...all, assigned: "", remembered: null }), "middle settings");
  assert.equal(of({ shares: JINX, setting: "auto" }), "bottom champion");
  assert.equal(of({ shares: LUX }), null, "support or mid: not clear");
  assert.equal(of({}), null);
  assert.equal(championLane({}), null);
});

test("a role left in the settings neither moves a champion nor counts as confirmed", () => {
  assert.equal(of({ setting: "middle", shares: JINX }), "bottom champion");
  assert.equal(of({ setting: "bottom", shares: JINX }), "bottom settings");
  assert.equal(of({ setting: "middle" }), "middle settings?", "nothing known about the champion");
  assert.equal(of({ setting: "top", shares: LUX }), "top settings?", "no clear lane to prefer, but not confirmed");
});

test("the lane of the champ select serves the same champion only, until the lobby", () => {
  const m = new LaneMemory();
  m.observe(222, "bottom");
  assert.equal(m.recall("222"), "bottom");
  assert.equal(m.recall("99"), null);
  assert.equal(m.recall(undefined), null);
  m.observe(222, "utility");
  assert.equal(m.recall("222"), "support", "role swap");
  m.observe(222, "");
  assert.equal(m.recall("222"), null, "a draft without roles does not keep the previous one");
  m.observe(222, "top");
  m.forget();
  assert.equal(m.recall("222"), null);
});

test("one log line per change, again at the next draft", () => {
  const lines = [];
  const log = new LaneLog((l) => lines.push(l));
  const mid = decideLane({ assigned: "middle" });
  log.note("a", mid); log.note("a", mid); log.note("a", null); log.note("a", null);
  log.clear();
  log.note("a", mid);
  assert.deepEqual(lines, ["Lane: middle (assigned)", "Lane: unknown, no role given", "Lane: middle (assigned)"]);
});

// ── The lane is kept by the mode service, whatever keys are visible ──
const { gameMode } = await loadTs("src/services/game-mode.ts", {
  "my-lane": "export const { laneMemory } = globalThis.__myLane;",
  "@elgato/streamdeck": STREAMDECK,
  "lcu-connector": "export const lcuConnector = { isConnected: () => true };",
  "lcu-api": "export const lcuApi = { getGameflowPhase: async () => globalThis.__phase, getChampSelectSession: async () => globalThis.__draft, get: async () => null };",
});
test("champ select -> game keeps the lane, the next lobby drops it", async () => {
  const at = async (phase) => { globalThis.__phase = phase; await gameMode.refresh(); return laneMemory.recall("222"); };
  globalThis.__draft = { localPlayerCellId: 2, myTeam: [{ cellId: 1, championId: 99, assignedPosition: "top" }, { cellId: 2, championId: 222, assignedPosition: "bottom" }] };
  assert.equal(await at("ChampSelect"), "bottom");
  for (const phase of ["GameStart", "InProgress", "Reconnect", "None"]) assert.equal(await at(phase), "bottom", phase);
  assert.equal(await at("Lobby"), null);
});

// ── The other users of a position ──
const P = (team, position, value) => ({ team, position, championName: "Jinx", level: 10, isDead: false, scores: { kills: 0, deaths: 0 }, items: [{ price: value, count: 1 }] });
test("players without a position are nobody's opponent", async () => {
  const { assessGameState } = await loadTs("src/services/game-state.ts");
  const against = (pos) => { const me = P("ORDER", pos, 0); return assessGameState(me, [me, P("CHAOS", pos, 9000)], 900).score; };
  assert.equal(against("NONE"), 0);
  assert.equal(against("BOTTOM"), -2);

  const { LaneIntel } = await loadTs("src/actions/lane-intel.ts", {
    "@elgato/streamdeck": `${STREAMDECK}\nexport const action = () => (c) => c; export class SingletonAction {}`,
    "game-client": "export const gameClient = {};", "game-mode": "export const gameMode = {};", "lol-icons": "export const getChampionIconByName = 0;",
  });
  const foe = (pos) => new LaneIntel().findEnemyLaner(P("ORDER", pos), [P("CHAOS", "TOP"), P("CHAOS", pos)]);
  assert.equal(foe("NONE"), null);
  assert.equal(foe(""), null);
  assert.equal(foe("MIDDLE").position, "MIDDLE");
});

test("champion statistics: no lane invented, for a position or for ARAM; not asked before Data Dragon is loaded", async () => {
  globalThis.__ready = false;
  const { ChampionStats, championStats } = await loadTs("src/services/champion-stats.ts", {
    "@elgato/streamdeck": STREAMDECK, "lolalytics-throttle": THROTTLED_FETCH, "disk-cache": DISK_CACHE,
    "data-dragon": dataDragonStub().replace("isReady: () => true", "isReady: () => globalThis.__ready"),
    "player-profile": "export const UNKNOWN_CHAMPION_PENALTY = -1;", prefs: "export const numPref = () => 1;",
  });
  assert.equal(ChampionStats.toLolalyticsLane("utility"), "support");
  assert.equal(ChampionStats.toLolalyticsLane(""), null);

  const cid = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [["222", "99", "103", "122", "86", "11", "1", "2", "3", "4", "5", "6"][i], { wr: 50, pr: 1, games: 6000 }]));
  globalThis.__fetchCalls = [];
  globalThis.__fetch = async (url) => { const lane = /lane=(\w+)/.exec(url)[1]; return { tier: { all: { lane: { [lane]: { cid } } } } }; };
  assert.equal(await championStats.getAramLane("jinx"), null);
  assert.equal(globalThis.__fetchCalls.length, 0);
  globalThis.__ready = true;
  assert.equal(await championStats.getAramLane("jinx"), "top", "asked as soon as the champions are there, not a minute later");
  assert.ok(champKey("Jinx") === "222");
});

test("CS colour: no benchmark without a known lane", async () => {
  const { KdaTracker } = await loadTs("src/actions/kda-tracker.ts", {
    "@elgato/streamdeck": `${STREAMDECK}\nexport const action = () => (c) => c; export class SingletonAction { get actions() { return globalThis.__actions; } }`,
    "game-client": "export const gameClient = { getAllData: async () => globalThis.__game, findMe: (d) => d.allPlayers[0] };",
    "lol-icons": "export const getChampionIconByName = async () => null;", prefs: "export const numPref = () => 6;",
  });
  const colour = async (position, gameTime = 600) => {
    const shown = {};
    globalThis.__actions = [{ isDial: () => true, setFeedback: async (f) => Object.assign(shown, f) }];
    globalThis.__game = { allPlayers: [{ ...P("ORDER", position), scores: { kills: 0, deaths: 0, assists: 0, creepScore: 20, wardScore: 0 } }], gameData: { gameTime } };
    const k = new KdaTracker();
    await (k.updateAll ?? k.updateKda ?? k.updateState).call(k);
    return shown.cs_line.color;
  };
  assert.equal(await colour("BOTTOM"), "#E74C3C");
  assert.equal(await colour("BOTTOM", 420), "#AAAAAA", "too early: minions come in steps of 10");
  assert.equal(await colour("UTILITY"), "#AAAAAA");
  assert.equal(await colour("NONE"), "#AAAAAA");
});

test("session preparation: a forgotten role does not choose the lane to prepare", async () => {
  const { dataRefresh } = await loadTs("src/services/data-refresh.ts", {
    "@elgato/streamdeck": STREAMDECK, "data-dragon": dataDragonStub(),
    "champion-stats": `export class ChampionStats { static toLolalytics(id) { return id.toLowerCase(); } }
export const championStats = { getLaneShares: async () => globalThis.__shares, getBlindPicks: async (lane) => { globalThis.__prepared = lane; return []; } };`,
    "item-builds": "export const itemBuilds = {};", "rune-data": "export const runeData = {};", "build-extras": "export const buildExtras = {};", "team-effects": "export const teamEffects = {};",
    "player-profile": "export const playerProfile = { getBonusMap: () => new Map(), getStatsTier: () => 'gold' };", "game-mode": "export const gameMode = {};", "lcu-connector": "export const lcuConnector = {};",
    prefs: "export const getPref = async () => globalThis.__role;", lolalytics: "export const outcomeOf = () => undefined;",
  });
  globalThis.__shares = new Map([[champKey("Jinx"), JINX], [champKey("Lux"), LUX]]);
  const lane = async (role, mains) => { globalThis.__role = role; globalThis.__prepared = null; dataRefresh.mainChampions = async () => mains.map(champKey); await dataRefresh.plan(); return globalThis.__prepared; };
  assert.equal(await lane("middle", ["Jinx"]), "bottom");
  assert.equal(await lane("middle", ["Jinx", "Lux"]), "middle", "one of your champions goes there");
  assert.equal(await lane("middle", []), "middle", "nothing else is known");
  assert.equal(await lane("auto", []), null);
});
