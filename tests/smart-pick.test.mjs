import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadTs, ROOT } from "./helpers/load.mjs";
import { champKey, dataDragonStub } from "./helpers/stubs.mjs";
import { CLIENT_STUBS, SHARES, client, deferred, draft, logs, reset, setGlobal, settle, picturesOf, surface } from "./helpers/actions.mjs";

// The whole action, polled on simulated drafts: what the key and the dial really show.
const { SmartPick } = await loadTs("src/actions/smart-pick.ts", {
  ...CLIENT_STUBS,
  "data-dragon": dataDragonStub().replace("isReady: () => true", "isReady: () => globalThis.__ready"),
  "champion-stats": `export class ChampionStats {
  static toLolalytics(id) { return id.toLowerCase(); }
}
export const championStats = {
  getLaneShares: () => globalThis.__stats.shares(),
  getBlindPicks: (lane) => globalThis.__stats.picks(lane),
  getBestOverallPick: (enemies, lane) => globalThis.__stats.picks(lane, enemies),
  getBanThreats: (alias, lane) => globalThis.__stats.bans(alias, lane),
  getPoolBans: (pool, lane) => globalThis.__stats.poolBans(pool, lane),
  getLaneBans: (lane) => globalThis.__stats.laneBans(lane),
};`,
  "team-effects": "export const teamEffects = { refine: async (p) => p }; export const guessLanes = (players) => players.filter((p) => p.lane);",
  "player-profile": "export const playerProfile = { getBonusMap: () => globalThis.__stats.bonus ?? new Map(), getMainChampions: () => globalThis.__stats.mains ?? [], getEnemyRecordMap: () => new Map(), getVersion: () => 1, getStatsTier: () => 'gold' };",
});

const pick = (name) => ({ alias: name.toLowerCase(), name, score: 53, details: "", comfort: true, counter: 53, synergy: 0, personal: 0 });
const LANE_PICKS = {
  top: ["Darius", "Garen", "Fiora"], jungle: ["Vi", "Amumu", "Zac"], middle: ["Ahri", "Syndra", "Zed"],
  bottom: ["Jinx", "Caitlyn", "Ashe"], support: ["Lulu", "Thresh", "Nami"],
};
const stats = globalThis.__stats = {};
let sp, key, dial;

beforeEach(() => {
  reset();
  globalThis.__ready = true;
  stats.asked = [];
  stats.shares = async () => SHARES;
  stats.picks = async (lane) => { stats.asked.push(lane); return LANE_PICKS[lane].map(pick); };
  stats.bans = async (alias, lane) => { stats.asked.push(`ban ${alias} ${lane}`); return [{ alias: "zed", name: "Zed", winRateVs: 47, share: 2.3, impact: 0.1 }]; };
  stats.poolBans = async () => []; stats.laneBans = async () => [];
  stats.bonus = stats.mains = undefined;
  sp = new SmartPick();
  key = surface("key", "k");
  dial = surface("dial", "d");
  globalThis.__actions = [key, dial];
});

/** Put the key on the deck, without the timer. `role` is the fallback chosen in the inspector. */
async function appear({ role, ...settings } = {}) {
  if (role) setGlobal({ smartPickRole: role });
  sp.startPolling = () => {};
  for (const action of globalThis.__actions) await sp.onWillAppear({ action, payload: { settings } });
}
const poll = async (session) => { if (session) client.session = session; await sp.updateSmartPick(); };

test("the role given by the client beats the role of the settings", async () => {
  await appear({ role: "middle" });
  await poll(draft({ position: "bottom" }));
  assert.deepEqual([...new Set(stats.asked)], ["bottom"]);
  assert.match(key.shown.text, /%\n[A-Z]+\nJinx$/);
  assert.deepEqual(picturesOf(key.shown.image), ["icon:jinx"]);
  assert.match(dial.shown.title, /^Blind · BOT/);
  assert.match(dial.shown.champ1_name, /Jinx/);
});

test("the role saved on a previous day (global settings) does not beat it either", async () => {
  setGlobal({ smartPickRole: "middle" });
  await appear();
  await poll(draft({ position: "utility" }));
  assert.deepEqual([...new Set(stats.asked)], ["support"]);
  assert.match(dial.shown.title, /· SUP/);
});

test("the settings are used when the client gives no role, and a change is followed", async () => {
  await appear({ role: "middle" });
  await poll(draft());
  assert.match(dial.shown.title, /· MID/);
  setGlobal({ smartPickRole: "jungle" });
  await poll();
  assert.match(dial.shown.title, /· JGL/);
});

test("the role shown by the inspector is the role used", async () => {
  // The inspector used to show the key's own setting (Auto when unset) while a role saved globally was used
  const html = fs.readFileSync(path.join(ROOT, "com.desstroct.lol-api.sdPlugin/ui/smart-pick.html"), "utf8");
  const select = /<sdpi-select ([^>]*)>\s*<option value="([^"]*)"/.exec(html);
  assert.match(select[1], /setting="smartPickRole" global/);
  assert.equal(select[2], "auto", "shown when nothing is saved");

  setGlobal({ smartPickRole: "auto" });
  globalThis.__actions = [surface("key", "old"), dial];
  sp.startPolling = () => {};
  for (const action of globalThis.__actions) await sp.onWillAppear({ action, payload: { settings: { role: "middle" } } }); // key set up by an older version
  assert.match(dial.shown.title, /· AUTO$/);
  await poll(draft());
  assert.deepEqual(stats.asked, []);
  assert.match(dial.all(), /Set role/);

  setGlobal({ smartPickRole: "middle" });
  client.phase = "Lobby";
  await poll();
  assert.match(dial.shown.title, /AUTO\/MID/, "a saved role is visible between drafts too");
});

test("a role swap during the draft is followed", async () => {
  await appear();
  await poll(draft({ position: "bottom" }));
  await poll(draft({ position: "middle" }));
  assert.match(key.shown.text, /%\n[A-Z]+\nAhri$/);
  assert.match(dial.shown.title, /· MID/);
  assert.match(dial.shown.champ1_name, /Ahri/);
});

test("the opponent of the lane is found for a support and gives matchup picks", async () => {
  await appear();
  await poll(draft({ position: "utility", enemies: [["Ahri", ""], ["Lux", ""]] }));
  assert.match(dial.shown.title, /^Smart · SUP/);
});

test("no role at all: say so, never top lane picks", async () => {
  await appear();
  await poll(draft());
  assert.deepEqual(stats.asked, []);
  assert.match(key.shown.text, /Set role/);
  assert.equal(key.shown.image, "");
  assert.match(dial.all(), /Set role/);
  await poll(draft({ position: "bottom" }));
  assert.match(key.shown.text, /%\n[A-Z]+\nJinx$/, "and it recovers");
  await poll(draft());
  assert.match(key.shown.text, /Set role/);
  assert.equal(key.shown.image, "", "no champion left behind");
  await poll(draft({ position: "bottom" }));
  assert.match(key.shown.text, /%\n[A-Z]+\nJinx$/, "the same draft again is drawn again");
});

test("no role but a champion hovered: the lane it is really played in", async () => {
  await appear();
  await poll(draft({ intent: "Jinx" }));
  assert.match(dial.shown.title, /· BOT/);
  await poll(draft({ intent: "Lux" }));
  assert.match(dial.all(), /Set role/, "Lux is played support and mid: not clear");
});

test("bans use the assigned lane, name it, and need a role too", async () => {
  await appear({ role: "middle" });
  await poll(draft({ position: "bottom", intent: "Jinx", ban: true }));
  assert.deepEqual([...new Set(stats.asked)], ["ban jinx bottom"]);
  assert.match(dial.shown.title, /BAN BOT/);
  assert.match(dial.shown.title, /for Jinx$/);
  assert.equal(key.shown.text, "BAN\nZed");
  stats.asked.length = 0;
  await appear({ role: "auto" });
  await poll(draft({ intent: "Lux", ban: true }));
  assert.deepEqual(stats.asked, []);
  assert.match(key.shown.text, /Set role/);
});

test("bans: hovering again after leaving the champion shows the bans again", async () => {
  await appear();
  const hover = draft({ position: "bottom", intent: "Jinx", ban: true });
  await poll(hover);
  await poll(draft({ position: "bottom", ban: true }));
  assert.doesNotMatch(key.shown.text + dial.all(), /Jinx/);
  assert.equal(key.shown.image, "");
  await poll(hover);
  assert.match(key.shown.text, /Zed/);
});

test("a late answer for the old lane never replaces the new one", async () => {
  await appear();
  const slow = deferred();
  const fast = stats.picks;
  stats.picks = (lane) => (lane === "middle" ? slow.promise : fast(lane));
  const old = poll(draft({ position: "middle" }));
  await settle();
  await poll(draft({ position: "bottom" }));
  assert.match(key.shown.text, /Jinx/);
  slow.resolve(LANE_PICKS.middle.map(pick));
  await old;
  await settle();
  assert.match(key.shown.text, /%\n[A-Z]+\nJinx$/);
  assert.match(dial.shown.title, /· BOT/);
  assert.match(dial.shown.champ1_name, /Jinx/);
});

test("a late answer after the draft, or a late ban, draws nothing", async () => {
  await appear();
  const slow = deferred();
  stats.picks = () => slow.promise;
  const old = poll(draft({ position: "middle" }));
  await settle();
  client.phase = "Lobby";
  await poll();
  slow.resolve(LANE_PICKS.middle.map(pick));
  await old;
  assert.equal(key.shown.image, "");
  assert.doesNotMatch(key.all() + dial.all(), /Ahri/);

  client.phase = "ChampSelect";
  const lateBan = deferred();
  stats.picks = async (lane) => LANE_PICKS[lane].map(pick);
  stats.bans = () => lateBan.promise;
  const ban = poll(draft({ position: "bottom", intent: "Jinx", ban: true }));
  await settle();
  await poll(draft({ position: "bottom" }));
  lateBan.resolve([{ alias: "zed", name: "Zed", winRateVs: 47, share: 2.3, impact: 0.1 }]);
  await ban;
  assert.match(key.shown.text, /Jinx/);
  assert.doesNotMatch(dial.all(), /Zed/);

  const emptyBan = deferred();
  stats.bans = () => emptyBan.promise;
  const none = poll(draft({ position: "bottom", intent: "Ahri", ban: true }));
  await settle();
  await poll(draft({ position: "bottom" }));
  emptyBan.resolve([]);
  await none;
  assert.match(key.shown.text, /Jinx/, "no late No data either");
});

test("a poll started before the role swap and finishing after it changes nothing", async () => {
  await appear();
  const slow = deferred();
  stats.shares = () => slow.promise; // first minutes of a fresh install
  const old = poll(draft({ intent: "Ahri" })); // no role yet: waits for the lanes of Ahri
  await settle();
  stats.shares = async () => SHARES;
  await poll(draft({ position: "bottom" }));
  slow.resolve(SHARES);
  await old;
  assert.match(key.shown.text, /%\n[A-Z]+\nJinx$/);
  assert.match(dial.shown.title, /· BOT/);
});

test("while the new lane loads nothing of the old one stays, even when rotating", async () => {
  await appear();
  await poll(draft({ position: "middle" }));
  const slow = deferred();
  stats.shares = () => slow.promise;
  const next = poll(draft({ position: "bottom" }));
  await settle();
  assert.equal(key.shown.image, "");
  assert.match(key.shown.text, /BOT\nSearching/);
  // The first key waits for the data: the dial is still on its way, and must not redraw mid picks either
  slow.resolve(SHARES);
  const picks = deferred();
  stats.picks = () => picks.promise;
  await settle();
  globalThis.__actions = [dial];
  const other = poll();
  await settle();
  await sp.onDialRotate({ action: dial, payload: { ticks: 1 } });
  assert.doesNotMatch(dial.all(), /Ahri|Syndra/);
  assert.match(dial.all(), /BOT.*Searching/);
  picks.resolve(LANE_PICKS.bottom.map(pick));
  await Promise.all([next, other]);
});

test("one download at a time for the same draft", async () => {
  await appear();
  globalThis.__actions = [key];
  const slow = deferred();
  stats.picks = (lane) => { stats.asked.push(lane); return slow.promise; };
  const first = poll(draft({ position: "bottom" }));
  await settle();
  await poll();
  await poll();
  assert.equal(stats.asked.length, 1);
  slow.resolve(LANE_PICKS.bottom.map(pick));
  await first;
  assert.match(key.shown.text, /Jinx/);
});

test("no data the first time is tried again, not kept for the whole draft", async (t) => {
  await appear();
  const good = stats.picks;
  stats.picks = async () => [];
  await poll(draft({ position: "bottom" }));
  assert.match(key.shown.text, /No data/);
  stats.picks = good;
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 20_000);
  await poll();
  assert.match(key.shown.text, /Jinx/);
});

test("the picks are ranked again when the lanes of the champions arrive", async () => {
  await appear();
  globalThis.__actions = [key];
  stats.shares = async () => new Map();
  await poll(draft({ position: "bottom" }));
  stats.shares = async () => SHARES;
  await poll();
  assert.equal(stats.asked.length, 2, "the first list could not be checked against the lanes really played");
});

test("a champion taken meanwhile leaves the suggestions", async () => {
  await appear();
  stats.picks = async () => ["Lux", "Jinx", "Ashe", "Caitlyn"].map(pick);
  await poll(draft({ position: "bottom" }));
  assert.match(key.shown.text, /Lux/);
  await poll(draft({ position: "bottom", enemies: [["Lux", ""]] })); // lane not clear: not part of the score
  assert.match(key.shown.text, /Jinx/);
});

test("nothing is asked before Data Dragon is loaded; Arena has no lanes", async () => {
  await appear();
  globalThis.__ready = false;
  await poll(draft({ position: "bottom" }));
  assert.deepEqual(stats.asked, []);
  assert.match(key.shown.text, /Loading/);
  globalThis.__ready = true;
  await poll();
  assert.match(key.shown.text, /Jinx/);
  client.mode = "CHERRY";
  await poll();
  assert.match(key.shown.text, /N\/A/);
});

test("a lost connection during the draft does not freeze the key on Offline", async () => {
  await appear();
  await poll(draft({ position: "bottom" }));
  client.connected = false;
  await poll();
  assert.match(key.shown.text, /Offline/);
  client.connected = true;
  await poll();
  assert.match(key.shown.text, /Jinx/);
});

test("the next draft starts clean", async () => {
  await appear();
  await poll(draft({ position: "middle" }));
  client.phase = "Lobby";
  await poll();
  assert.equal(key.shown.image, "");
  await sp.onDialRotate({ action: dial, payload: { ticks: 1 } });
  assert.doesNotMatch(dial.all(), /Ahri|Syndra/);
  client.phase = "ChampSelect";
  await poll(draft({ position: "bottom" }));
  assert.match(key.shown.text, /%\n[A-Z]+\nJinx$/);
});

test("the log says once which lane is used and why, without names", async () => {
  await appear({ role: "middle" });
  globalThis.__actions = [key];
  await poll(draft());
  await poll();
  await poll(draft({ position: "bottom" }));
  const lines = logs("SmartPick").filter((m) => /^Lane/.test(m));
  assert.deepEqual(lines, ["Lane: middle (settings)", "Lane: bottom (assigned)"]);
});

// ── Your champions first ──
const scored = (name, score, own = false, counter = score) => ({ ...pick(name), score, counter, comfort: own });
const MIXED = [scored("Kog'Maw", 55), scored("Twitch", 54), scored("Jinx", 52, true), scored("Ziggs", 51.5), scored("Ashe", 50, true)];
const shown = () => [1, 2, 3].map((i) => dial.shown[`champ${i}_name`]);
const hold = (action) => sp.longPress(action.id);

test("your champions come first, then one other that scores better, marked TRY", async () => {
  await appear();
  stats.picks = async () => MIXED;
  await poll(draft({ position: "bottom" }));
  assert.match(key.shown.text, /\d+%\nPICK\nJinx/);
  assert.deepEqual(shown(), ["★Jinx", "★Ashe", "Kog'Maw"]);
  assert.match(dial.shown.champ3_wr, /^TRY 55%$/);
  assert.match(dial.shown.title, /Yours/);
  await sp.onDialRotate({ action: dial, payload: { ticks: 5 } });
  assert.deepEqual(shown(), ["★Jinx", "★Ashe", "Kog'Maw"], "nothing else to scroll to");
});

test("no outsider when yours is the best; the full list when none of yours is free", async () => {
  await appear();
  stats.picks = async () => [scored("Jinx", 53, true), scored("Twitch", 52)];
  await poll(draft({ position: "bottom" }));
  assert.deepEqual(shown(), ["★Jinx", "", ""]);
  stats.picks = async () => MIXED;
  await poll(draft({ position: "bottom", enemies: [["Jinx", ""], ["Ashe", ""]] }));
  assert.deepEqual(shown(), ["Kog'Maw", "Twitch", "Ziggs"]);
  assert.match(dial.shown.title, /Mix/, "and the title says so");
});

test("one of yours with too few games against this opponent is still proposed", async () => {
  await appear();
  stats.shares = async () => new Map([...SHARES, [champKey("Caitlyn"), { bottom: 1 }]]);
  stats.picks = async (lane, enemies) => (enemies ? [scored("Twitch", 54), scored("Ziggs", 53), scored("Kog'Maw", 51)] : MIXED);
  await poll(draft({ position: "bottom", enemies: [["Caitlyn", "bottom"]] }));
  assert.match(key.shown.text, /\d+%\nPICK\nJinx/);
  setGlobal({ smartPickMode: "counter" });
  await poll();
  assert.deepEqual(shown(), ["Twitch", "Ziggs", "Kog'Maw"], "a lane win rate is no matchup");
});

test("the ranking chosen by a hold is kept for the next draft and for every key", async () => {
  await appear();
  stats.picks = async () => MIXED;
  await poll(draft({ position: "bottom" }));
  await hold(dial);
  assert.deepEqual(shown(), ["Kog'Maw", "Twitch", "★Jinx"]);
  assert.equal(globalThis.__sd.store.smartPickMode, "mix");
  await poll();
  assert.match(key.shown.text, /Kog'Maw/, "the key follows");
  client.phase = "Lobby";
  await poll();
  client.phase = "ChampSelect";
  await poll(draft({ position: "bottom" }));
  assert.match(key.shown.text, /Kog'Maw/);
});

test("a hard matchup is said on the key and the dial, with the measured chances", async () => {
  await appear();
  stats.picks = async () => [{ ...scored("Jinx", 49.6, true, 47), personal: 2.6, games: 3000 }];
  await poll(draft({ position: "bottom" }));
  assert.match(key.shown.text, /^47%\nRISKY\nJinx$/);
  assert.equal(dial.shown.champ1_wr, "RISKY 47%");
});

test("the bonus for knowing a champion is never shown as a chance to win", async () => {
  await appear();
  stats.picks = async () => [{ ...scored("Jinx", 55.4, true, 52.4), personal: 3 }, { ...scored("Ashe", 51.2, true, 48.6), personal: 2.6 }];
  await poll(draft({ position: "bottom" }));
  assert.equal(key.shown.text, "52%\nPICK\nJinx");
  assert.deepEqual([dial.shown.champ1_wr, dial.shown.champ2_wr], ["52%", "49%"]);
});

test("a key says try for a champion that is not yours, and warns when yours loses here", async () => {
  await appear();
  stats.picks = async () => [scored("Twitch", 57)];
  await poll(draft({ position: "bottom" }));
  assert.equal(key.shown.text, "57%\nTRY\nTwitch");
  stats.picks = async () => [scored("Jinx", 50, true, 48)];
  await poll(draft({ position: "bottom", enemies: [["Caitlyn", ""]] }));
  assert.equal(key.shown.text, "48%\nPICK\nJinx");
  assert.match(Buffer.from(key.shown.image.split(",")[1], "base64").toString(), /<path d="M92 0h5L71 92h-5z" fill="#FFB547"/, "orange, not green");
});

test("Counter shows the matchup alone, without the team part", async () => {
  await appear();
  setGlobal({ smartPickMode: "counter" });
  stats.picks = async () => [{ ...pick("Twitch"), score: 56, counter: 52, synergy: 4 }];
  await poll(draft({ position: "bottom" }));
  assert.equal(key.shown.text, "52%\nPICK\nTwitch");
});

// ── Bans before and after a champion is declared ──
const threat = (name) => ({ alias: name.toLowerCase(), name, winRateVs: 47, share: 5, impact: 0.1 });
/** Jinx, Ashe and Caitlyn are mine, Ashe the most played */
function mine() {
  stats.bonus = new Map([["1", {}]]);
  stats.mains = ["Ashe", "Ahri", "Jinx", "Caitlyn"].map(champKey);
  stats.poolBans = async (pool) => { stats.asked.push(`pool ${pool}`); return ["Draven", "Jinx", "Twitch", "Zed"].map(threat); };
  stats.laneBans = async (lane) => { stats.asked.push(`lane ${lane}`); return [threat("Nilah")]; };
}
const bansAsked = () => stats.asked.filter((x) => / /.test(x));

test("no champion declared: bans for the ones I play, then for the one I declare, and back", async () => {
  mine();
  await appear();
  const none = draft({ position: "bottom", ban: true });
  await poll(none);
  assert.deepEqual([...new Set(bansAsked())], ["pool ashe,jinx,caitlyn"], "most played first");
  assert.equal(key.shown.text, "BAN\nDraven");
  assert.match(dial.shown.title, /BAN BOT · your champions/);
  assert.doesNotMatch(dial.all(), /Jinx/, "never one of mine");
  await poll(draft({ position: "bottom", intent: "Jinx", ban: true }));
  assert.match(key.shown.text, /^BAN\nZed/);
  await poll(none);
  assert.match(key.shown.text, /^BAN\nDraven/);
});

test("none of mine in the lane: the lane's strongest, without a personal win rate", async () => {
  mine();
  stats.bonus = new Map();
  await appear();
  await poll(draft({ position: "bottom", ban: true }));
  assert.equal(key.shown.text, "BAN\nNilah");
  assert.match(dial.shown.title, /lane threats/);
});

test("a declared champion without data keeps the bans of my pool", async () => {
  mine();
  stats.bans = async () => [];
  await appear();
  await poll(draft({ position: "bottom", intent: "Zac", ban: true }));
  assert.match(key.shown.text, /^BAN\nDraven/);
});

test("never the champion a teammate declared or is banning, nor one already gone", async () => {
  mine();
  await appear();
  const session = draft({ position: "bottom", ban: true, allies: [["", "middle"], ["", "top"]] });
  session.myTeam[1].championPickIntent = Number(champKey("Draven"));
  await poll(session);
  assert.match(key.shown.text, /Twitch/);
  session.actions[0].push({ actorCellId: 2, type: "ban", isInProgress: true, completed: false, championId: Number(champKey("Twitch")) });
  await poll(structuredClone(session));
  assert.match(key.shown.text, /Zed/);
  session.actions[0].push({ actorCellId: 7, type: "ban", isInProgress: false, completed: true, championId: Number(champKey("Ashe")) });
  await poll(structuredClone(session));
  assert.equal(bansAsked().at(-1), "pool jinx,caitlyn", "a banned champion of mine no longer counts");
});
