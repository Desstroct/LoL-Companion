import test from "node:test";
import assert from "node:assert/strict";
import { loadTs, fixture } from "./helpers/load.mjs";
import { dataDragonStub, itemId, champKey } from "./helpers/stubs.mjs";
import { SDK, deferred, logs, picturesOf, settle, surface } from "./helpers/actions.mjs";

// The whole action, polled on simulated games: what the dial really shows.
const items = fixture("items.json").items;
const { compactPaths } = await loadTs("src/services/item-paths.ts");
const boots = (id) => !!items[id]?.tags.includes("Boots") && items[id].gold.purchasable;
const paths = compactPaths(fixture("itemsets.json")["jinx-bottom"], boots);
const STEELCAPS = itemId("Plated Steelcaps"), GREAVES = itemId("Berserker's Greaves");
const FIXED = [itemId("Infinity Edge"), GREAVES, itemId("Bloodthirster"), itemId("Lord Dominik's Regards"), itemId("Guardian Angel"), itemId("Runaan's Hurricane")];

const { laneMemory } = globalThis.__myLane = await loadTs("src/services/my-lane.ts");
const { BestItem } = await loadTs("src/actions/best-item.ts", {
  "my-lane": "export const { decideLane, laneMemory, toLane, LaneLog } = globalThis.__myLane;", // the same memory as the test
  "@elgato/streamdeck": SDK,
  "data-dragon": dataDragonStub().replace("getItem: (id) => items[String(id)],", "getItem: (id) => globalThis.__parts?.[id] ?? items[String(id)],").replace("isReady:", `getDefensiveBootsId: (t) => t === "ad" ? ${STEELCAPS} : ${itemId("Mercury's Treads")}, getItemComponents: () => [], isReady:`),
  "game-client": "export const gameClient = { getAllData: async () => globalThis.__game, findMe: (d) => d.allPlayers[0] };",
  "game-mode": "export const gameMode = { isARAM: () => globalThis.__mode === 'ARAM', isArena: () => globalThis.__mode === 'CHERRY' };",
  "item-builds": `export class ItemBuilds { static toAlias(n) { return n.toLowerCase(); } }
export const itemBuilds = { getBuild: async (...a) => { globalThis.__asked = a; return globalThis.__byLane?.[a[1]] ?? globalThis.__build; } };`,
  "lol-icons": "export const getItemIcon = async (id) => `icon:${id}`; export const prefetchItemIcons = () => {};",
  prefs: "export const flagPref = (k) => (globalThis.__flags ?? {})[k] ?? true; export const getPref = async () => globalThis.__role;",
  "champion-stats": `export const championStats = { getLaneShares: async () => globalThis.__shares ?? new Map(), getAramLane: async () => null }; export const getDamageType = () => "mixed";`,
});

const player = (championName, team, owned = [], o = {}) => ({
  championName, team, position: "BOTTOM", level: 10, isDead: false,
  items: owned.map((id) => ({ itemID: id, count: 1, price: 0 })),
  scores: { kills: 0, deaths: 0, assists: 0, creepScore: 0, ...o },
});
/** Poll once on a game and return the dial content. */
async function show({ thin = false, mine = [], gold = 0, enemies = [], runes = [], bootsShare = { [GREAVES]: 0.9, [STEELCAPS]: 0.1 }, style = "ad", time = 600, action = new BestItem() }) {
  const shown = {};
  globalThis.__actions = [{ id: "d", isDial: () => true, isKey: () => false, setFeedback: async (f) => Object.assign(shown, f) }];
  globalThis.__build = { startingItems: [itemId("Doran's Blade")], fullBuild: FIXED, paths, style, boots: bootsShare, thin };
  globalThis.__game = {
    allPlayers: [player("Jinx", "ORDER", mine), ...enemies],
    activePlayer: { currentGold: gold, fullRunes: { generalRunes: runes.map((id) => ({ id })), primaryRuneTree: { id: 8000 }, secondaryRuneTree: { id: 8300 } } },
    gameData: { gameTime: time }, events: { Events: [] },
  };
  await action.updateAll();
  return { ...shown, title: shown.title?.value ?? shown.title };
}
const cost = (id) => items[id].gold.total;
const DORAN = itemId("Doran's Blade");
const first = (await show({ mine: [DORAN] })).item_name;
const firstId = Number(Object.keys(items).find((id) => items[id].name === first));

test("the starting items show until something is bought, the free trinket does not count", async () => {
  assert.match((await show({})).title, /^STARTING/);
  assert.match((await show({ mine: [3340] })).title, /^STARTING/);
  assert.match((await show({ mine: [DORAN] })).title, /^NEXT/);
});

test("the style guessed from the runes is passed on as a guess", async () => {
  await show({ mine: [DORAN] });
  assert.deepEqual(globalThis.__asked.slice(2), ["ad", true]);
  await show({ mine: [firstId] });
  assert.deepEqual(globalThis.__asked.slice(2), ["ad", false]);
});

test("BUY NOW comes as soon as the full price is there, not before", async () => {
  assert.equal((await show({ mine: [DORAN], gold: cost(firstId) })).status_text, "BUY NOW!");
  assert.notEqual((await show({ mine: [DORAN], gold: cost(firstId) - 1 })).status_text, "BUY NOW!");
});

const adTeam = Array.from({ length: 4 }, () => player("Zed", "CHAOS", [itemId("Infinity Edge")]));
/** Everything owned but the boots: the boots are what is shown next. */
const allButBoots = FIXED.filter((id) => id !== GREAVES);

test("defensive boots only for champions who really buy them", async () => {
  const usual = await show({ mine: allButBoots.slice(0, 4), enemies: adTeam, bootsShare: { [GREAVES]: 0.99, [STEELCAPS]: 0.007 } });
  const adapted = await show({ mine: allButBoots.slice(0, 4), enemies: adTeam });
  assert.equal(usual.item_name, "Berserker's Greaves");
  assert.equal(adapted.item_name, "Plated Steelcaps");
});

test("Magical Footwear: no boots proposed while waiting for the free ones", async () => {
  const mine = allButBoots.slice(0, 4);
  assert.equal((await show({ mine })).item_name, "Berserker's Greaves");
  assert.notEqual((await show({ mine, runes: [8304] })).item_name, "Berserker's Greaves");
});

test("a charged item counts as the one bought: no Manamune for the owner of Muramana", async () => {
  const other = FIXED.filter((id) => id !== firstId);
  const saved = FIXED.splice(0, FIXED.length, 3004, ...other.slice(0, 5));
  globalThis.__flags = { conditionalItems: false };
  assert.equal((await show({ mine: [DORAN] })).item_name, "?3004"); // Manamune, not in the pinned items
  assert.notEqual((await show({ mine: [DORAN, 3042] })).item_name, "?3004"); // Manamune, not in the pinned items
  globalThis.__flags = {};
  FIXED.splice(0, FIXED.length, ...saved);
});

test("an item the shop refuses next to an owned one is never the next purchase", async () => {
  const saved = FIXED.splice(0, FIXED.length, itemId("Lord Dominik's Regards"), GREAVES, itemId("Mortal Reminder"), itemId("Infinity Edge"));
  globalThis.__flags = { conditionalItems: false };
  assert.equal((await show({ mine: [saved[3], GREAVES] })).item_name, "Infinity Edge");
  globalThis.__flags = {};
  FIXED.splice(0, FIXED.length, ...saved);
});

test("a build from too few games says so on every view", async () => {
  assert.match((await show({ thin: true })).title, /LOW DATA/);
  assert.match((await show({ thin: true, mine: [DORAN] })).title, /LOW DATA/);
  assert.doesNotMatch((await show({ mine: [DORAN] })).title, /LOW DATA/);
});

// ── Which lane the build is for ──
/** Poll one action on a game where the position of Jinx is what the game says. */
async function onLane(position, { action = new BestItem(), role, shares, mode } = {}) {
  const shown = {};
  globalThis.__actions = [{ id: "d", isDial: () => true, isKey: () => false, setFeedback: async (f) => Object.assign(shown, f) }];
  Object.assign(globalThis, { __asked: null, __role: role, __shares: shares, __mode: mode });
  globalThis.__build = { startingItems: [DORAN], fullBuild: FIXED, paths, style: "ad", boots: {}, thin: false };
  globalThis.__game = {
    allPlayers: [{ ...player("Jinx", "ORDER", [DORAN]), position }],
    activePlayer: { currentGold: 0, fullRunes: { generalRunes: [], primaryRuneTree: { id: 8000 }, secondaryRuneTree: { id: 8300 } } },
    gameData: { gameTime: 900 }, events: { Events: [] },
  };
  try { await action.updateAll(); } finally { Object.assign(globalThis, { __role: undefined, __shares: undefined, __mode: undefined }); }
  return { shown, lane: globalThis.__asked?.[1] ?? null };
}
const JINX = new Map([[champKey("Jinx"), { bottom: 0.99, middle: 0.01 }]]);

test("the lane of the game is used, an unknown one is never top", async () => {
  assert.equal((await onLane("BOTTOM", { role: "middle" })).lane, "bottom");
  assert.equal((await onLane("UTILITY")).lane, "support");
  for (const nothing of ["", "NONE"]) {
    const { lane, shown } = await onLane(nothing);
    assert.equal(lane, null);
    assert.equal(shown.item_name, "Role unknown");
    assert.equal(shown.item_icon, "");
    assert.equal((await onLane(nothing, { shares: JINX })).lane, "bottom", "Jinx has one lane");
    assert.equal((await onLane(nothing, { shares: JINX, role: "middle" })).lane, "bottom", "whatever role was left in the settings");
    assert.equal((await onLane(nothing, { role: "middle" })).lane, "middle", "the settings are all there is");
  }
  assert.ok(logs("BestItem").includes("Lane: bottom (champion)"));
});

test("the lane of the champ select fills in for the game, for that champion only", async () => {
  laneMemory.observe(Number(champKey("Jinx")), "utility");
  assert.equal((await onLane("", { shares: JINX })).lane, "support");
  assert.equal((await onLane("MIDDLE")).lane, "middle", "the game itself comes first");
  laneMemory.observe(Number(champKey("Ahri")), "utility");
  assert.equal((await onLane("", { shares: JINX })).lane, "bottom");
  laneMemory.forget();
});

test("Arena shows no Summoner's Rift build, ARAM none without a known lane", async () => {
  const arena = await onLane("", { shares: JINX, mode: "CHERRY" });
  assert.equal(arena.lane, null);
  assert.match(arena.shown.item_name, /Arena/);
  const aram = await onLane("", { shares: JINX, mode: "ARAM" });
  assert.equal(aram.lane, null);
  assert.equal(aram.shown.item_name, "No data");
});

test("a build still loading for the previous lane is not taken for the new one", async () => {
  const slow = deferred();
  const other = { startingItems: [DORAN], fullBuild: [itemId("Rabadon's Deathcap"), ...FIXED.slice(1)], paths: undefined, style: "ap", boots: {}, thin: false };
  globalThis.__byLane = { middle: slow.promise };
  const action = new BestItem();
  const old = onLane("MIDDLE", { action });
  await settle();
  const now = await onLane("BOTTOM", { action });
  slow.resolve(other);
  await old;
  globalThis.__byLane = undefined;
  assert.equal(now.lane, "bottom");
  assert.deepEqual(action.getState("d").currentBuild.fullBuild, FIXED);
  assert.notEqual((await onLane("BOTTOM", { action })).shown.item_name, "Rabadon's Deathcap");
});

test("the key says what to do now: buy, buy a part, or how much is missing", async () => {
  const key = async (o) => {
    const k = surface("key", "k");
    await show(o);
    globalThis.__actions = [k];
    await new BestItem().updateAll();
    return [k.shown.text, picturesOf(k.shown.image)];
  };
  const full = cost(firstId);
  assert.deepEqual(await key({ mine: [DORAN], gold: full }), [`${(Math.floor(full / 100) / 10).toFixed(1)}k\nBUY`, [`icon:${firstId}`]]);
  // The recorded items have no recipe: give this one a 1300 gold part
  globalThis.__parts = {
    [firstId]: { ...items[firstId], from: ["900001"], gold: { ...items[firstId].gold, base: full - 1300 } },
    900001: { name: "Part", tags: [], gold: { total: 1300, base: 1300, purchasable: true } },
  };
  assert.deepEqual(await key({ mine: [DORAN], gold: 1350 }), ["1.3k\nPART", ["icon:900001", `icon:${firstId}`]], "the part to buy, and the item it leads to");
  assert.match((await key({ mine: [DORAN], gold: 1200 }))[0], /\nNEED$/);
  globalThis.__parts = undefined;
  assert.match((await key({ mine: [DORAN], gold: 10 }))[0], /^\d\.\dk\nNEED$/);
  assert.match((await key({ mine: [DORAN], gold: full, thin: true }))[0], /\nBUY\nLow data$/);
  assert.deepEqual(await key({}), [`${cost(DORAN)}g\nSTART\nDoran's Blade`, [`icon:${DORAN}`]]);
  assert.match((await key({ mine: [...Object.keys(items).map(Number).filter((id) => items[id].gold.total >= 2000 && !boots(id)).slice(0, 6), GREAVES] }))[0], /^BUILD\nDONE\n/);
});

test("losing or facing a fed enemy never changes the first item for one that nobody buys first", async () => {
  const losing = { kills: 1, deaths: 9 };
  const fed = [player("Zed", "CHAOS", [itemId("Infinity Edge")], { kills: 15, deaths: 1 })];
  const show2 = async (mine, style = "ad") => {
    const shown = {};
    const real = globalThis.__game;
    await show({ mine, enemies: fed, style }); // builds the game
    Object.assign(globalThis.__game.allPlayers[0].scores, losing);
    globalThis.__game.gameData.gameTime = 1500;
    globalThis.__actions = [{ id: "d", isDial: () => true, isKey: () => false, setFeedback: async (f) => Object.assign(shown, f) }];
    await new BestItem().updateAll();
    globalThis.__game = real;
    return shown;
  };
  const s = await show2([DORAN]);
  assert.equal(s.item_name, first);
  assert.doesNotMatch(s.title.value, /SAFE|vs/);
  // Without a known style the armor item is not held back by the two-item rule of AD builds
  globalThis.__flags = { adaptiveItems: false };
  const t = await show2([DORAN], null);
  globalThis.__flags = undefined;
  assert.equal(t.item_name, first);
  assert.doesNotMatch(t.title.value, /vs/);
});

const others = Object.keys(items).map(Number).filter((id) => items[id].gold.total >= 2000 && !FIXED.includes(id) && !boots(id)).slice(0, 6);

test("bot lane: the boots have their own slot, six items besides them", async () => {
  assert.match((await show({ mine: [DORAN] })).title, /^NEXT \d\/7/);
  assert.notEqual((await show({ mine: [...others.slice(0, 5), GREAVES] })).item_name, "Complete!", "five items and the boots");
  assert.equal((await show({ mine: [...others, GREAVES] })).item_name, "Complete!");
  assert.equal((await show({ mine: others })).item_name, "Complete!", "no boots in the list proves nothing");
  // The whole usual build: a sixth item follows, a new one that is not boots
  const sixth = (await show({ mine: FIXED })).item_name;
  const id = Number(Object.keys(items).find((k) => items[k].name === sixth));
  assert.ok(id && !FIXED.includes(id) && !boots(id), sixth);
  assert.equal((await show({ mine: [...FIXED, id] })).item_name, "Complete!");
});

test("elsewhere the boots take one of the six slots", async () => {
  const mid = async (mine) => {
    const shown = {};
    await show({ mine });
    globalThis.__game.allPlayers[0].position = "MIDDLE";
    globalThis.__actions = [{ id: "d", isDial: () => true, isKey: () => false, setFeedback: async (f) => Object.assign(shown, f) }];
    await new BestItem().updateAll();
    return shown;
  };
  assert.match((await mid([DORAN])).title.value, /^NEXT \d\/6/);
  assert.equal((await mid([...others.slice(0, 5), GREAVES])).item_name, "Complete!");
  assert.notEqual((await mid([...others.slice(0, 4), GREAVES])).item_name, "Complete!");
});

test("bot lane: boots gone to the quest slot are not proposed again", async () => {
  const mine = [DORAN, FIXED[0]];
  assert.equal((await show({ mine })).item_name, items[GREAVES].name, "before the quest, boots are advised");
  const action = new BestItem();
  await show({ mine: [...mine, GREAVES], action });
  const after = await show({ mine, action });
  const same = await show({ mine: [...mine, GREAVES] });
  assert.equal(after.item_name, same.item_name, "same advice as with the boots in the list");
  assert.ok(!boots(Number(Object.keys(items).find((k) => items[k].name === after.item_name))));
  // The plugin restarted during the game: nothing was seen, but the quest is over
  assert.equal((await show({ mine, time: 800 })).item_name, same.item_name);
  // Next game: forgotten
  globalThis.__game = null;
  await action.updateAll();
  assert.equal((await show({ mine, action })).item_name, items[GREAVES].name);
});
