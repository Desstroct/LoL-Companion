import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";

const { assessGameState, adaptOrderToState } = await loadTs("src/services/game-state.ts");

const P = (team, position, k, d, level, value) => ({ team, position, level, scores: { kills: k, deaths: d }, items: [{ price: value, count: 1 }] });
const filler = (team, kills) => Array.from({ length: 3 }, (_, i) => P(team, "X" + i, i === 0 ? kills : 0, 0, 8, 1000));
const game = (me, mine, foe, theirs) => [me, ...mine, foe, ...theirs];
const MIN = 6 * 60 + 1;

test("a heavily lost game is behind, a heavily won one is ahead, a level one is even", () => {
  let me = P("ORDER", "MIDDLE", 0, 3, 8, 1500), foe = P("CHAOS", "MIDDLE", 5, 0, 9, 2700);
  let a = assessGameState(me, game(me, filler("ORDER", 3), foe, filler("CHAOS", 4)), MIN);
  assert.deepEqual([a.state, a.score], ["behind", -8]);

  me = P("ORDER", "MIDDLE", 6, 0, 10, 3000); foe = P("CHAOS", "MIDDLE", 0, 4, 8, 1200);
  assert.equal(assessGameState(me, game(me, filler("ORDER", 4), foe, filler("CHAOS", 0)), MIN).state, "ahead");

  me = P("ORDER", "MIDDLE", 2, 2, 9, 2000); foe = P("CHAOS", "MIDDLE", 2, 2, 9, 2000);
  a = assessGameState(me, game(me, filler("ORDER", 1), foe, filler("CHAOS", 1)), MIN);
  assert.deepEqual([a.state, a.score], ["even", 0]);
});

test("nothing is judged before minute six", () => {
  const me = P("ORDER", "MIDDLE", 0, 3, 8, 1500), foe = P("CHAOS", "MIDDLE", 5, 0, 9, 2700);
  assert.deepEqual(assessGameState(me, game(me, filler("ORDER", 3), foe, filler("CHAOS", 4)), 300), { state: "even", score: 0 });
});

test("a state is entered at 3 and left at 1.5, so a score near the line does not flip the build", () => {
  const me = P("ORDER", "MIDDLE", 1, 3, 9, 1800), foe = P("CHAOS", "MIDDLE", 2, 1, 9, 2000); // score about -2.3
  const all = game(me, filler("ORDER", 1), foe, filler("CHAOS", 0));
  assert.equal(assessGameState(me, all, MIN, "even").state, "even", "-2.3 does not enter behind");
  assert.equal(assessGameState(me, all, MIN, "behind").state, "behind", "-2.3 does not leave behind");

  const m2 = P("ORDER", "MIDDLE", 2, 3, 9, 2000), f2 = P("CHAOS", "MIDDLE", 2, 2, 9, 2000);
  assert.equal(assessGameState(m2, game(m2, filler("ORDER", 1), f2, filler("CHAOS", 1)), MIN, "behind").state, "even", "-1 leaves behind");
  const m3 = P("ORDER", "MIDDLE", 3, 2, 9, 2000), f3 = P("CHAOS", "MIDDLE", 2, 3, 9, 2000);
  assert.equal(assessGameState(m3, game(m3, filler("ORDER", 1), f3, filler("CHAOS", 1)), MIN, "ahead").state, "even", "a small lead leaves ahead");
});

test("without a lane opponent only kills, deaths and team kills count", () => {
  const me = P("ORDER", "", 0, 3, 8, 1500), foe = P("CHAOS", "", 5, 0, 9, 2700);
  const a = assessGameState(me, game(me, filler("ORDER", 3), foe, filler("CHAOS", 4)), MIN);
  assert.deepEqual([a.state, a.score], ["behind", -5]);
});

// 1 Kraken (offense) | 9 boots | 3 Infinity Edge (offense) | 4 Thornmail (armor) | 5 Force of Nature (MR) | 6 Guardian Angel | 7 bruiser
const TAGS = { 1: ["Damage", "AttackSpeed"], 3: ["Damage", "CriticalStrike"], 4: ["Armor", "Health"], 5: ["SpellBlock", "Health"], 6: ["Armor", "Damage"], 7: ["Health", "Damage"], 9: ["Boots"] };
const opt = (owned = [], enemyType = null) => ({ isOwned: (id) => owned.includes(id), tagsOf: (id) => TAGS[id] ?? [], isBoots: (id) => id === 9, enemyType });
const build = [1, 9, 3, 4, 5, 6];

test("the build is only reordered when behind", () => {
  assert.deepEqual(adaptOrderToState(build, "ahead", opt()), { build, changed: false });
  assert.equal(adaptOrderToState(build, "even", opt()).changed, false);
});

test("when behind, a defensive item moves ahead of a pure-offense next item", () => {
  assert.deepEqual(adaptOrderToState(build, "behind", opt()).build, [4, 1, 9, 3, 5, 6]);
  assert.deepEqual(adaptOrderToState(build, "behind", opt([], "ap")).build, [5, 1, 9, 3, 4, 6], "magic damage calls for resistance");
  assert.deepEqual(adaptOrderToState(build, "behind", opt([], "ad")).build, [4, 1, 9, 3, 5, 6], "physical damage calls for armor");
  assert.deepEqual(adaptOrderToState(build, "behind", opt([1])).build, [1, 9, 4, 3, 5, 6], "works from the next item still to buy");
});

test("the reordering does nothing when it would not help", () => {
  assert.equal(adaptOrderToState([7, 9, 3, 4], "behind", opt()).changed, false, "next item is already a bruiser item");
  assert.equal(adaptOrderToState([1, 9], "behind", opt()).changed, false, "one item left");
  assert.equal(adaptOrderToState([1, 9, 3], "behind", opt()).changed, false, "no defensive item to bring forward: never adds one");
  assert.equal(adaptOrderToState(build, "behind", opt([1, 3, 4, 5, 6])).changed, false, "everything bought");
});

test("the reordering is a permutation and never mutates its input", () => {
  const before = [...build];
  const r = adaptOrderToState(build, "behind", opt());
  assert.deepEqual(build, before);
  assert.deepEqual([...r.build].sort(), [...build].sort());
});
