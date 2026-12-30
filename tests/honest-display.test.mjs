// What the screens are allowed to say: real prices, real win rates, no advice at the wrong moment.
import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { STREAMDECK } from "./helpers/stubs.mjs";
import { wordsOf } from "./helpers/actions.mjs";

const SDK = `${STREAMDECK}\nexport const action = () => (c) => c; export class SingletonAction { get actions() { return globalThis.__actions; } }`;
const ICONS = "export const getChampionIconByName = async () => null; export const getRankedEmblemIcon = async () => null;";
const CLIENT = "export const gameClient = { getAllData: async () => globalThis.__game, findMe: (d) => d.allPlayers[0] };";

const surface = (dial) => {
  const shown = {};
  return { id: dial ? "dial" : "key", shown, isDial: () => dial, setFeedback: async (f) => Object.assign(shown, f), setImage: async (image) => { shown.title = ""; shown.key = wordsOf(image); }, setTitle: async (title) => { shown.title = title; } };
};
const player = (team, championName, more = {}) => ({
  team, championName, position: "TOP", level: 9, isDead: false, respawnTimer: 0, items: [],
  scores: { kills: 0, deaths: 0, assists: 0, creepScore: 50, wardScore: 0 }, ...more,
});

test("gold is short, whole and never rounded up", async () => {
  const { formatGold } = await loadTs("src/services/gold.ts");
  const { formatNeed } = await loadTs("src/services/gold.ts");
  assert.deepEqual([850.2, 1201].map(formatNeed), ["851g", "1.3k"], "what is missing is rounded up");
  assert.deepEqual([843.21, 1000, 1299.9, 2850, 0, -5].map(formatGold), ["843g", "1.0k", "1.2k", "2.8k", "0g", "0g"]);
});

test("item prices of the live game are replaced by the full ones", async () => {
  const { withFullPrices } = await loadTs("src/services/gold.ts");
  const data = { allPlayers: [{ items: [{ itemID: 3006, price: 300, count: 1 }, { itemID: 999999, price: 42, count: 1 }] }, {}] };
  const out = withFullPrices(data, (id) => ({ 3006: 1100 })[id], () => false);
  assert.deepEqual(out.allPlayers.map((p) => p.items.map((i) => i.price)), [[1100, 42], []]);
  assert.equal(data.allPlayers[0].items[0].price, 300, "the payload itself is left alone");
});

test("the game client serves full prices", async () => {
  const { gameClient } = await loadTs("src/services/game-client.ts", { "data-dragon": "export const dataDragon = { getItem: (id) => id === '3006' ? { gold: { total: 1100 } } : undefined };" });
  gameClient.request = async () => ({ allPlayers: [{ items: [{ itemID: 3006, price: 300 }] }] });
  assert.equal((await gameClient.getAllData()).allPlayers[0].items[0].price, 1100);
});

test("Lane Intel gives the respawn time without telling to push, and one step of minions is not a gap", async () => {
  const { LaneIntel } = await loadTs("src/actions/lane-intel.ts", { "@elgato/streamdeck": SDK, "game-client": CLIENT, "lol-icons": ICONS, "game-mode": "export const gameMode = { isARAM: () => false, isArena: () => false };" });
  const show = async (foe) => {
    globalThis.__actions = [surface(true), surface(false)];
    globalThis.__game = { events: { Events: [] }, allPlayers: [player("ORDER", "Shaco"), player("CHAOS", "Yorick", foe)] };
    await new LaneIntel().updateAll();
    return globalThis.__actions.map((a) => a.shown);
  };
  const [dial, key] = await show({ isDead: true, respawnTimer: 19.4 });
  assert.equal(dial.spike_text.value, "💀 Foe dead 20s");
  assert.equal(key.key, "20s\nDEAD\nYorick");
  assert.equal((await show({ level: 10 }))[1].key, "0g\nEVEN\nLv 9 v 10");
  const lane = async (foe, mine = {}) => {
    globalThis.__actions = [surface(false)];
    globalThis.__game = { events: { Events: [] }, allPlayers: [player("ORDER", "Shaco", mine), player("CHAOS", "Yorick", foe)] };
    await new LaneIntel().updateAll();
    return globalThis.__actions[0].shown.key;
  };
  const item = (price) => ({ items: [{ itemID: 1, price, count: 1 }] });
  const farm = (creepScore) => ({ scores: { kills: 0, deaths: 0, assists: 0, creepScore, wardScore: 0 } });
  assert.equal(await lane(item(650)), "-650g\nBEHIND\nLv 9 v 9");
  assert.equal(await lane({}, item(1300)), "+1.3k\nAHEAD\nLv 9 v 9");
  assert.equal(await lane(farm(80)), "-30 CS\nBEHIND\nLv 9 v 9");
  assert.equal(await lane(farm(80), item(1300)), "+1.3k\nEVEN\nLv 9 v 9", "one says ahead, the other behind");
  assert.equal(await lane({ level: 11 }), "0g\nBEHIND\nLv 9 v 11");
  const cs = async (creepScore) => (await show({ scores: { kills: 0, deaths: 0, assists: 0, creepScore, wardScore: 0 } }))[0].items_text;
  assert.deepEqual(await cs(60), { value: "CS -10 · Itm even", color: "#AAAAAA" });
  assert.equal((await cs(70)).color, "#E74C3C");
});

test("Comp Check describes the enemy team and does not judge yours", async () => {
  const { CompCheck } = await loadTs("src/actions/comp-check.ts", {
    "@elgato/streamdeck": SDK, "game-client": CLIENT, "game-mode": "export const gameMode = {};", "data-dragon": "export const dataDragon = {};",
    "lcu-api": "export const lcuApi = {};", "lcu-connector": "export const lcuConnector = {};", "enemy-needs": "export const readEnemyNeeds = () => [];",
    "champion-stats": "export const championStats = { analyzeComp: (k) => ({ count: k.length, adCount: k.filter((x) => x === 'ad').length, apCount: k.filter((x) => x === 'ap').length, hasTank: k.includes('tank'), avgDefense: 1, tags: [] }) };",
  });
  const show = async (ally, enemy) => {
    globalThis.__actions = [surface(true)];
    await new CompCheck().render(ally, enemy);
    return globalThis.__actions[0].shown;
  };
  for (const ally of [["ad", "ad", "ad"], ["ap", "ap", "ap"], ["ad", "ap", "tank"]]) {
    const s = await show(ally, ["ad", "ap"]);
    assert.equal(s.advice_text.value, "");
    assert.equal(s.ally_text.color, "#FFFFFF");
  }
  assert.equal((await show(["ad"], ["ad", "ad", "ad"])).advice_text.value, "→ Stack armor");
  const key = async (...a) => {
    globalThis.__actions = [surface(false)];
    await new CompCheck().render(...a);
    return globalThis.__actions[0].shown.key;
  };
  assert.equal(await key(["ad"], ["ad", "ad", "ad"]), "BUY\nARMOR\nvs 3AD");
  assert.equal(await key(["ad", "ap"], ["ad"], { need: "antiheal", who: ["Soraka"] }), "BUY\nANTI-HEAL\nvs Soraka");
  assert.equal(await key(["ad", "ap"], ["ad"]), "TEAMS\n1AP 1AD\nvs 1AD");
});

test("Session Stats suggests a break between games only, and survives a change of page", async () => {
  const { SessionStats } = await loadTs("src/actions/session-stats.ts", {
    "@elgato/streamdeck": SDK, "lol-icons": ICONS, "game-mode": "export const gameMode = { getPhase: () => globalThis.__phase };",
    "data-dragon": "export const dataDragon = { getChampionByKey: () => undefined };", "lcu-connector": "export const lcuConnector = { isConnected: () => true };",
    "lcu-api": "export const lcuApi = { getCurrentRankedStats: async () => globalThis.__ranked, get: async () => ({ games: { games: globalThis.__matches } }) };",
    prefs: "export const numPref = () => 3;",
  });
  const s = new SessionStats();
  s.startPolling = () => {};
  const [dial, key] = globalThis.__actions = [surface(true), surface(false)];
  const ranked = (losses) => ({ queueMap: { RANKED_SOLO_5x5: { tier: "GOLD", division: "IV", leaguePoints: 47, wins: 10, losses } } });
  globalThis.__matches = []; globalThis.__phase = "InProgress"; globalThis.__ranked = ranked(10);
  await s.updateAll();
  const later = Date.now() + 60_000;
  globalThis.__matches = [1, 2, 3].map((i) => ({ queueId: 420, gameId: i, gameCreation: later + i, gameDuration: 1800, participants: [{ championId: 1, stats: { win: false, kills: 1, deaths: 1, assists: 1 } }] }));
  s.matchCache = null; globalThis.__ranked = ranked(13);
  await s.updateAll();
  assert.equal(dial.shown.streak_text.value, "💀 3L");
  assert.notEqual(dial.shown.champ_text.value, "Take a break?");
  assert.equal(key.shown.key, "SESSION\n±0 LP\n0W 3L");
  globalThis.__phase = "Lobby";
  await s.updateAll();
  assert.equal(dial.shown.champ_text.value, "Take a break?");
  assert.equal(key.shown.key, "BREAK?\n±0 LP\n3 losses");

  key.shown.key = "";
  s.onWillDisappear({ action: key });
  await s.updateAll();
  assert.equal(key.shown.key, "BREAK?\n±0 LP\n3 losses", "the session is not lost, and the key is drawn again");
});

test("the boots of bot laners count for nothing: the quest hides those of one of them", async () => {
  const { withFullPrices } = await loadTs("src/services/gold.ts");
  const p = (position, ...ids) => ({ position, items: ids.map((itemID) => ({ itemID, count: 1, price: 1 })) });
  const value = (x) => x.items.reduce((s, i) => s + i.price, 0);
  const out = withFullPrices({ allPlayers: [p("BOTTOM", 3031, 3006), p("BOTTOM", 3031), p("TOP", 3031, 3006)] }, (id) => ({ 3006: 1100, 3031: 3500 })[id], (id) => id === "3006");
  assert.deepEqual(out.allPlayers.map(value), [3500, 3500, 4600]);
});
