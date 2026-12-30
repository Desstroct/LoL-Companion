import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { STREAMDECK, dataDragonStub, champKey } from "./helpers/stubs.mjs";

const { laneShares, aramLane, isLanePick, laneOdds } = await loadTs("src/services/draft-scoring.ts");
const CHAMPION_STATS = `export class ChampionStats { static toLolalytics(id) { return id.toLowerCase(); } }`;
const { findEnemyLaner } = await loadTs("src/services/champ-select-utils.ts", { "data-dragon": dataDragonStub, "champion-stats": CHAMPION_STATS });
const { classifyMode } = await loadTs("src/services/game-mode.ts", { "@elgato/streamdeck": STREAMDECK, "lcu-connector": "export const lcuConnector = {};", "lcu-api": "export const lcuApi = {};" });

// Real shares measured on 16.24
const row = (name, games) => ({ key: champKey(name), games });
const shares = laneShares({
  top: [row("Trundle", 69), row("Shyvana", 5), row("Pantheon", 40)],
  jungle: [row("Jarvan IV", 96), row("Trundle", 27), row("Shyvana", 95), row("Pantheon", 10)],
  middle: [row("Lux", 37), row("Pantheon", 11)],
  bottom: [row("Lux", 8)],
  support: [row("Lux", 55), row("Lulu", 100), row("Trundle", 4), row("Pantheon", 39)],
});
const session = (...names) => ({ theirTeam: names.map((n) => ({ championId: Number(champKey(n)), assignedPosition: "" })) });
const laner = (pos, ...names) => findEnemyLaner(session(...names), pos, shares)?.name ?? null;

test("lane shares add up to one per champion", () => {
  assert.ok(Math.abs(shares.get(champKey("Trundle")).top - 0.69) < 1e-9);
  assert.equal(shares.get(champKey("Lulu")).support, 1);
});

test("junglers and supports are not taken for the top laner (real drafts)", () => {
  assert.equal(laner("top", "Lulu"), null);
  assert.equal(laner("top", "Jarvan IV", "Shyvana"), null);
  assert.equal(laner("top", "Jarvan IV", "Trundle", "Lulu"), "Trundle");
  assert.equal(laner("utility", "Lux", "Lulu"), "Lulu", "the one who plays the lane the most");
  assert.equal(laner("utility", "Lulu", "Lux"), "Lulu", "whatever the pick order");
});

test("a revealed position wins, and tags still work without lane data", () => {
  const s = session("Lulu", "Trundle");
  s.theirTeam[0].assignedPosition = "top";
  assert.equal(findEnemyLaner(s, "top", shares).name, "Lulu");
  assert.equal(findEnemyLaner(session("Trundle"), "top").name, "Trundle");
  const bot = session("Lulu", "Trundle");
  bot.theirTeam[1].assignedPosition = "utility";
  assert.equal(findEnemyLaner(bot, "support", shares).name, "Trundle", "the client says utility, we say support");
  assert.equal(findEnemyLaner(session("Trundle"), "", shares), null);
  assert.equal(findEnemyLaner(session("Trundle"), "NONE", shares), null);
  assert.equal(findEnemyLaner(session("Lulu"), "support", shares).name, "Lulu", "our own lane names work too");
});

test("picks: the champion's main lane, or a second lane really played there", () => {
  // Shares and pick rates measured on 16.24 in the bottom lane
  const bot = new Map(Object.entries({
    Jinx: { bottom: 1 }, "Kog'Maw": { middle: 0.16, bottom: 0.8 }, Ziggs: { middle: 0.4, bottom: 0.6 },
    Mel: { middle: 0.54, bottom: 0.37, support: 0.09 }, "Aurelion Sol": { middle: 0.63, bottom: 0.26 },
    Hwei: { middle: 0.68, bottom: 0.21 }, Malzahar: { top: 0.09, middle: 0.87, bottom: 0.03 },
    Senna: { bottom: 0.4, support: 0.6 },
  }).map(([n, s]) => [champKey(n), s]));
  const ok = (name, pr, defaultLane) => isLanePick({ key: champKey(name), pr, defaultLane }, "bottom", bot);
  for (const [name, pr] of [["Jinx", 9.9], ["Kog'Maw", 2.6], ["Ziggs", 1], ["Senna", 2]]) assert.ok(ok(name, pr), name);
  for (const [name, pr] of [["Mel", 1.24], ["Aurelion Sol", 0.73], ["Hwei", 1.14], ["Malzahar", 0.19], ["Hwei", 5]]) assert.ok(!ok(name, pr), name);
  const none = (defaultLane) => isLanePick({ key: champKey("Malzahar"), pr: 9, defaultLane }, "bottom", new Map());
  assert.equal(none("middle"), false, "lane data missing: the main lane decides, nothing is let through");
  assert.equal(none("bottom"), true);
  assert.equal(none(undefined), false);
});

test("lane opponent: the enemies are looked at together", () => {
  const s = new Map([[champKey("Yasuo"), { top: 0.45, middle: 0.55 }], [champKey("Ahri"), { middle: 0.99, support: 0.01 }], [champKey("Darius"), { top: 0.97, jungle: 0.03 }]]);
  const mid = (...n) => findEnemyLaner(session(...n), "middle", s)?.name ?? null;
  const top = (...n) => findEnemyLaner(session(...n), "top", s)?.name ?? null;
  assert.equal(mid("Yasuo"), null, "55% alone is a coin toss");
  assert.equal(mid("Yasuo", "Darius"), "Yasuo", "Darius takes the top lane");
  assert.equal(top("Yasuo", "Ahri"), "Yasuo", "Ahri takes the middle lane");
  assert.equal(mid("Yasuo", "Ahri"), "Ahri");
  assert.ok(Math.abs(laneOdds([{ key: champKey("Yasuo") }], "middle", s)[0] - 0.55) < 0.02);
  assert.deepEqual(laneOdds([], "middle", s), []);
});

test("ARAM uses a lane build rather than a support or jungle one", () => {
  const of = (n) => aramLane(shares.get(champKey(n)));
  assert.equal(of("Lux"), "middle");
  assert.equal(of("Lulu"), "support", "nothing else exists");
  assert.equal(of("Jarvan IV"), "jungle");
  assert.equal(of("Shyvana"), "jungle", "5% top is not a build");
  assert.equal(aramLane(undefined), "middle");
});

test("game modes: ARAM Mayhem is ARAM, a new mode follows its map, never the previous game", () => {
  assert.equal(classifyMode("KIWI", 12), "ARAM");
  assert.equal(classifyMode("KIWI"), "ARAM", "known by name before the map is");
  assert.equal(classifyMode("aram"), "ARAM");
  assert.equal(classifyMode("PRACTICETOOL", 11), "CLASSIC");
  assert.equal(classifyMode("CHERRY", 30), "CHERRY");
  assert.equal(classifyMode("NEWMODE", 12), "ARAM");
  assert.equal(classifyMode("URF", 11), "CLASSIC");
  assert.equal(classifyMode("NEWMODE", 99), null);
});
