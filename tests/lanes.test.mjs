import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { STREAMDECK, dataDragonStub, champKey } from "./helpers/stubs.mjs";

const { laneShares, aramLane, playedInLane } = await loadTs("src/services/draft-scoring.ts");
const CHAMPION_STATS = `export class ChampionStats {
  static toLolalytics(id) { return id.toLowerCase(); }
  static toLolalyticsLane(p) { return { utility: "support" }[p] ?? p; }
}`;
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
  assert.equal(findEnemyLaner(session("Trundle"), "", shares), null);
});

test("picks: only champions really played in the lane, or your own comfort picks", () => {
  const p = (name, comfort) => ({ name, comfort });
  const kept = (picks, s = shares) => playedInLane(picks, "top", s, (x) => champKey(x.name)).map((x) => x.name);
  assert.deepEqual(kept([p("Lux"), p("Trundle"), p("Shyvana"), p("Pantheon")]), ["Trundle", "Pantheon"]);
  assert.deepEqual(kept([p("Lux", true)]), ["Lux"]);
  assert.deepEqual(kept([p("Lux")], new Map()), ["Lux"], "no lane data: nothing is hidden");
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
