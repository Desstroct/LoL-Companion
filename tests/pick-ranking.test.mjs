import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";

const { rankPicks, shownMode } = await loadTs("src/services/pick-ranking.ts", { "champion-stats": "" });

/** counter = win rate against this opponent, you = personal part */
const p = (name, counter, { you = 0, own = false, games = 3000, team = 0, ...rest } = {}) =>
  ({ alias: name.toLowerCase(), name, counter, synergy: team, personal: you, score: counter + team + you, comfort: own, games, details: "", ...rest });
const own = (name, counter, o) => p(name, counter, { you: 2, own: true, ...o });
const show = (picks, mode = "yours") => rankPicks(picks, mode).map((x) => `${x.name}${x.hard ? " HARD" : x.isNew ? " NEW" : ""}`);

// Win rates against Yorick, top, 16.24, on the scale where 50 is even
const YORICK = [p("Yone", 55.8), p("Volibear", 53.8, { you: 1 }), own("Sett", 53.4), own("Nasus", 51.1), own("Mordekaiser", 49.7), own("Teemo", 48)];
const without = (...names) => YORICK.filter((x) => !names.includes(x.name));

test("into Yorick: Sett first, the best outsider on the first screen, Teemo last and marked", () => {
  assert.deepEqual(show(YORICK), ["Sett", "Nasus", "Yone NEW", "Mordekaiser", "Teemo HARD"]);
});

test("only a hard champion left: a clearly better pick comes first", () => {
  assert.deepEqual(show(without("Sett", "Nasus", "Mordekaiser")), ["Yone NEW", "Teemo HARD"]);
});

test("under 4 measured points, the champion you know stays first", () => {
  assert.deepEqual(show([own("Teemo", 48), own("Gnar", 46), p("Jax", 51.9)]), ["Teemo HARD", "Jax NEW", "Gnar HARD"]);
});

test("a hard pick stays first when nothing scores better", () => {
  assert.deepEqual(show([own("Mordekaiser", 44), p("Jax", 48.5)]), ["Mordekaiser HARD"], "an outsider that loses too is no answer");
  assert.deepEqual(show([own("Mordekaiser", 48, { you: 3 }), p("Jax", 50)]), ["Mordekaiser HARD"], "knowing the champion is worth more here");
});

test("the teams count, not only the lane", () => {
  assert.deepEqual(show([own("Mordekaiser", 48, { team: 2 })]), ["Mordekaiser"]);
  assert.deepEqual(show([own("Sett", 50, { team: -2 })]), ["Sett HARD"]);
});

test("a rare matchup neither demotes yours nor promotes another", () => {
  assert.deepEqual(show([own("Mordekaiser", 40, { games: 900 }), p("Galio", 60, { games: 900 })]), ["Mordekaiser"]);
});

test("no opponent known: a champion of yours is never marked", () => {
  const blind = (x) => ({ ...x, games: undefined });
  assert.deepEqual(show([blind(own("Mordekaiser", 48)), blind(p("Kayle", 53.8))]), ["Mordekaiser", "Kayle NEW"]);
});

test("counter hides the picks without a matchup, mix changes nothing", () => {
  const picks = [own("Jinx", 53, { noMatchup: true }), p("Twitch", 52), p("Ashe", 54, { you: -1 })];
  assert.deepEqual(show(picks, "counter"), ["Ashe", "Twitch"]);
  assert.deepEqual(show(picks, "mix"), ["Jinx", "Twitch", "Ashe"]);
  assert.equal(shownMode([p("Twitch", 52)], "yours"), "mix");
});
