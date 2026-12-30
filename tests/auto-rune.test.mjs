import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { dataDragonStub } from "./helpers/stubs.mjs";
import { CLIENT_STUBS, SHARES, client, deferred, draft, logs, reset, settle, surface } from "./helpers/actions.mjs";

// Auto Rune and Skill Order polled on simulated drafts: which lane is asked, and what is applied.
const KEYSTONES = { top: 8010, jungle: 8021, middle: 8112, bottom: 8008, support: 8214 };
const STATS = `export class ChampionStats { static toLolalytics(id) { return id.toLowerCase(); } }
export const championStats = { getLaneShares: () => globalThis.__shares(), getAramLane: async () => globalThis.__aram };`;
const EXTRAS = `export const buildExtras = { get: async (alias, lane) => {
  globalThis.__skills.push(alias + " " + lane);
  return { spells: lane === "jungle" ? [11, 4] : [4, 7], skills: [{ order: "QWE", sequence: 123123123123123, winRate: 52, pickRate: 60, games: 9000, source: "most_common" }] };
} };`;
const stubs = { ...CLIENT_STUBS, "data-dragon": dataDragonStub(), "champion-stats": STATS, "build-extras": EXTRAS };
const { AutoRune } = await loadTs("src/actions/auto-rune.ts", {
  ...stubs, "rune-data": "export const runeData = { getRecommendedRunes: (alias, lane) => globalThis.__runes(alias, lane) };",
});
const { SkillOrder } = await loadTs("src/actions/skill-order.ts", { ...stubs, "game-client": "export const gameClient = { isInGame: async () => false, getActivePlayer: async () => null };" });

const page = (lane) => [{ primaryStyleId: 8000, subStyleId: 8100, selectedPerkIds: [KEYSTONES[lane]], winRate: 52, games: 5000, pickRate: 40, source: "most_common", keystoneName: lane, identical: true }];
let asked;
beforeEach(() => {
  reset();
  asked = [];
  globalThis.__skills = [];
  globalThis.__aram = "middle";
  globalThis.__shares = async () => SHARES;
  globalThis.__runes = async (alias, lane) => { asked.push(`${alias} ${lane}`); return page(lane); };
});
const start = (...surfaces) => { globalThis.__actions = surfaces; return new AutoRune(); };
const poll = async (a, session) => { if (session) client.session = session; await a.updateState(); };

test("the assigned role wins over the settings, for the display and for what is applied", async () => {
  const key = surface("key", "k", { role: "middle", autoApply: true });
  const ar = start(key);
  await poll(ar, draft({ position: "bottom", champion: "Jinx", locked: true }));
  assert.deepEqual(asked, ["jinx bottom"]);
  assert.deepEqual(client.applied, [KEYSTONES.bottom]);
  assert.equal(key.shown.text, "DONE\nbottom");
});

test("a role swap reloads and applies the runes of the new lane", async () => {
  const key = surface("key", "k", { autoApply: true });
  const ar = start(key);
  await poll(ar, draft({ position: "utility", champion: "Lux", locked: true }));
  await poll(ar, draft({ position: "middle", champion: "Lux", locked: true }));
  assert.deepEqual(asked, ["lux support", "lux middle"]);
  assert.deepEqual(client.applied, [KEYSTONES.support, KEYSTONES.middle]);
  assert.equal(key.shown.text, "DONE\nmiddle");
});

test("no role from the client: settings, else the champion's own lane, else nothing", async () => {
  const mid = surface("key", "k", { role: "middle", autoApply: true });
  await poll(start(mid), draft({ champion: "Lux", locked: true }));
  assert.deepEqual(client.applied, [KEYSTONES.middle], "Lux is played mid");

  client.applied.length = 0;
  await poll(start(mid), draft({ champion: "Jinx", locked: true }));
  assert.deepEqual(client.applied, [KEYSTONES.bottom], "a forgotten Mid does not give Jinx mid runes");

  client.applied.length = 0;
  asked.length = 0;
  const auto = surface("key", "k", { autoApply: true });
  await poll(start(auto), draft({ champion: "Lux", locked: true }));
  assert.deepEqual([asked, client.applied], [[], []]);
  assert.match(auto.shown.text, /Lux\nSet role/);
});

test("the settings lane is not applied by itself when nothing confirms it, a tap does", async () => {
  globalThis.__shares = async () => new Map();
  const key = surface("key", "k", { role: "middle", autoApply: true });
  const ar = start(key);
  const session = draft({ champion: "Jinx", locked: true });
  await poll(ar, session);
  await poll(ar, session);
  assert.deepEqual(client.applied, []);
  assert.match(key.shown.text, /^MID\nTAP/);
  ar.onKeyDown({ action: key, payload: { settings: key.settings } });
  await ar.onKeyUp({ action: key, payload: { settings: key.settings } });
  assert.deepEqual(client.applied, [KEYSTONES.middle]);
});

test("several keys, one role each: all shown, only the lane of this game applied by itself", async () => {
  const mid = surface("key", "m", { role: "middle", keepRole: true, autoApply: true });
  const sup = surface("key", "s", { role: "utility", keepRole: true, autoApply: true });
  const ar = start(mid, sup);
  const session = draft({ position: "utility", champion: "Lux", locked: true });
  await poll(ar, session);
  await poll(ar, session);
  assert.match(mid.shown.text, /^MID\nTAP/);
  assert.match(sup.shown.text, /^(DONE|RUNES)\nsupport$/);
  assert.deepEqual(client.applied, [KEYSTONES.support]);
});

test("late runes of another champion or lane are neither shown nor applied", async () => {
  const slow = deferred();
  const fast = globalThis.__runes;
  globalThis.__runes = (alias, lane) => (alias === "ahri" ? slow.promise : fast(alias, lane));
  const key = surface("key", "k", { autoApply: true });
  const ar = start(key);
  const old = poll(ar, draft({ position: "bottom", champion: "Ahri" }));
  await settle();
  await poll(ar, draft({ position: "bottom", champion: "Jinx", locked: true }));
  slow.resolve(page("middle"));
  await old;
  await poll(ar);
  assert.match(key.shown.text, /^(DONE|RUNES)\nbottom$/);
  assert.deepEqual(client.applied, [KEYSTONES.bottom]);
  assert.equal(ar.getState("k").lastRunes[0].keystoneName, "bottom");
});

test("no runes for a champion: tried again after a pause, not at every poll", async (t) => {
  globalThis.__runes = async (alias, lane) => { asked.push(lane); return []; };
  const key = surface("key", "k");
  const ar = start(key);
  const session = draft({ position: "bottom", champion: "Jinx" });
  await poll(ar, session);
  await poll(ar, session);
  assert.equal(asked.length, 1);
  assert.match(key.shown.text, /No data/);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 31_000);
  await poll(ar, session);
  assert.equal(asked.length, 2);
});

test("ARAM: a lane stands in only when it is known", async () => {
  client.mode = "ARAM";
  const key = surface("key", "k", { role: "top" });
  await poll(start(key), draft({ champion: "Jinx" }));
  assert.deepEqual(asked, ["jinx middle"]);
  globalThis.__aram = null;
  await poll(start(key), draft({ champion: "Jinx" }));
  assert.equal(asked.length, 1);
  assert.match(key.shown.text, /No data/);
});

test("Skill Order follows the same rules", async () => {
  const key = surface("key", "k", { role: "middle" });
  globalThis.__actions = [key];
  const so = new SkillOrder();
  await poll(so, draft({ position: "bottom", champion: "Jinx" }));
  await poll(so, draft({ position: "utility", champion: "Lux" }));
  await poll(so, draft({ position: "middle", champion: "Lux" }));
  assert.deepEqual(globalThis.__skills, ["jinx bottom", "lux support", "lux middle"]);
  assert.ok(logs("SkillOrder").includes("Lane: support (assigned)"));
  key.settings.role = "auto";
  await poll(so, draft({ champion: "Lux" }));
  assert.equal(globalThis.__skills.length, 3);
  assert.match(key.shown.text, /Lux\nSet role/);
  assert.equal(key.shown.image, "");
  await poll(so, draft({ champion: "Jinx" }));
  assert.equal(globalThis.__skills.at(-1), "jinx bottom");
});

test("the key says when the runes are in but the summoner spells were refused", async () => {
  const key = surface("key", "k", { autoApply: true });
  client.noSpells = true;
  await poll(start(key), draft({ position: "bottom", champion: "Jinx", locked: true }));
  assert.deepEqual(client.applied, [KEYSTONES.bottom]);
  assert.equal(key.shown.text, "RUNES\nbottom");
});

test("a key in manual mode, or unsure of the lane, says to tap", async () => {
  const key = surface("key", "k", { autoApply: false });
  await poll(start(key), draft({ position: "bottom", champion: "Jinx", locked: true }));
  assert.equal(key.shown.text, "BOT\nTAP\nbottom");
  assert.deepEqual(client.applied, []);
});

test("the best win rate page never hides the lane a tap would apply", async () => {
  globalThis.__runes = async (alias, lane) => [{ ...page(lane)[0], source: "highest_wr", identical: false }];
  const key = surface("key", "k", { autoApply: false });
  await poll(start(key), draft({ position: "bottom", champion: "Jinx", locked: true }));
  assert.equal(key.shown.text, "BOT\nTAP\nbottom\nBEST");
});

test("the confirmation stays during the game, then leaves", async () => {
  const dial = surface("dial", "d", { autoApply: true });
  const ar = start(dial);
  await poll(ar, draft({ position: "bottom", champion: "Jinx", locked: true }));
  assert.equal(dial.shown.status_text, "✓");
  for (const phase of ["GameStart", "InProgress"]) {
    client.phase = phase;
    await poll(ar);
    assert.equal(dial.shown.status_text, "✓", phase);
  }
  const before = client.applied.length;
  await ar.onDialUp({ action: dial, payload: { settings: {} } });
  assert.equal(client.applied.length, before, "a press during the game changes nothing");
  client.phase = "EndOfGame";
  await poll(ar);
  assert.equal(dial.shown.rune_name, "Waiting...");
  // The same champion again: applied again, not believed done
  client.phase = "ChampSelect";
  await poll(ar, draft({ position: "bottom", champion: "Jinx", locked: true }));
  assert.equal(client.applied.length, before + 1);
});

test("a draft cancelled after the runes went in does not stay confirmed", async () => {
  const dial = surface("dial", "d", { autoApply: true });
  const ar = start(dial);
  await poll(ar, draft({ position: "bottom", champion: "Jinx", locked: true }));
  client.phase = "Matchmaking";
  await poll(ar);
  assert.equal(dial.shown.rune_name, "Waiting...");
});

test("runes applied from a key are confirmed on the dial too, unless it shows another page", async () => {
  const key = surface("key", "k", {}), dial = surface("dial", "d", {});
  const ar = start(key, dial);
  await poll(ar, draft({ position: "bottom", champion: "Jinx", locked: true }));
  assert.equal(dial.shown.status_text, "Tap");
  ar.onKeyDown({ action: key });
  await ar.onKeyUp({ action: key, payload: { settings: {} } });
  assert.equal(dial.shown.status_text, "✓");

  globalThis.__runes = async () => [...page("bottom"), { ...page("top")[0], source: "highest_wr" }];
  await poll(ar, draft({ position: "bottom", champion: "Ahri", locked: true }));
  await ar.onDialRotate({ action: dial, payload: { settings: {} } });
  ar.onKeyDown({ action: key });
  await ar.onKeyUp({ action: key, payload: { settings: {} } });
  assert.notEqual(dial.shown.status_text, "✓");
});
