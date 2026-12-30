// The drawn keys: two lines, readable sizes, names that survive.
import test from "node:test";
import assert from "node:assert/strict";
import { loadTs, fixture } from "./helpers/load.mjs";
import { dataDragonStub } from "./helpers/stubs.mjs";
import { SDK, picturesOf, wordsOf } from "./helpers/actions.mjs";

const { photoKey, textKey, shortName, showKey, showText, KEY } = await loadTs("src/services/key-image.ts");
const svg = (image) => Buffer.from(image.split(",")[1], "base64").toString();
const sizes = (image) => [...svg(image).matchAll(/font-size="([\d.]+)"/g)].map((m) => Number(m[1]));

test("every champion name is written in 17 px or more, and stays recognisable", () => {
  const names = ["Aurelion Sol", "Twisted Fate", "Miss Fortune", "Renata Glasc", "Nunu & Willump", "Mordekaiser", "Heimerdinger", "Kog'Maw", "Dr. Mundo", "Cassiopeia", "Fiddlesticks", "Tahm Kench", "Jarvan IV"];
  for (const name of names) {
    const image = photoKey({ art: ["data:x"], head: "RISKY 48%", main: name, color: KEY.good });
    assert.ok(Math.min(...sizes(image)) >= 17, `${name}: ${sizes(image)}`);
    assert.ok(wordsOf(image).split("\n")[1].startsWith(name.slice(0, 4)), wordsOf(image));
  }
  assert.equal(shortName("Nunu & Willump"), "Nunu");
  assert.equal(shortName("Aurelion Sol", 90), "Aurelion…");
  assert.match(shortName("Abcdefghijklmnopqrstuvwxyz"), /^Abcdefgh.*…$/);
});

test("no heading or advice is cut", () => {
  for (const t of ["RISKY 48%", "TRY 100%", "✓ APPLIED", "✓ LOW DATA", "AUTO · MID", "TAP · JGL", "BUY NOW", "ITEM 6/6", "FOE DEAD", "SHOP 12.5k", "LAST RANK", "FLEX 53%", "53% · 1212g", "LEVEL UP", "MAX ORDER", "GOLD @15", "STRONG ON", "WEAKER ON", "MOST USED", "AFTER LOSS", "BETTER IN", "PATTERNS", "ANTI-HEAL", "ARMOR PEN", "MAGIC PEN", "Grandmaster", "Platinum III", "12/10/25", "None clear", "3L · Break?", "vs 3AP 2AD", "Stormraider", "Electrocute", "Dark Harvest", "Lethal Tempo", "First Strike"]) assert.equal(shortName(t, 122), t);
});

test("text is escaped, and never drawn on the picture", () => {
  const image = photoKey({ art: ["data:p"], head: "A<B", main: "Kog'Maw & \"x\"", color: KEY.info, badge: { text: "9v10", color: KEY.even } });
  assert.match(svg(image), /A&lt;B/);
  assert.doesNotMatch(svg(image), /A<B/);
  const lines = [...svg(image).matchAll(/<text x="72" y="(\d+)"/g)].map((m) => Number(m[1]));
  assert.ok(lines.length === 2 && lines.every((y) => y > 100));
  assert.deepEqual(picturesOf(image), ["data:p"]);
});

test("missing pictures leave the words; several stand side by side", () => {
  assert.equal(wordsOf(photoKey({ art: [null], head: "BAN", main: "Yone", color: KEY.bad })), "BAN\nYone");
  assert.equal(picturesOf(photoKey({ art: ["a", null, "b", "c", "d"], head: "", main: "", color: KEY.bad })).length, 3);
  assert.equal(wordsOf(textKey({ head: "LEVEL UP", main: "Q", sub: "", color: KEY.info })), "LEVEL UP\nQ");
});

test("a drawing empties the title, a message removes the drawing", async () => {
  const shown = {};
  const a = { setImage: async (i) => { shown.image = i; }, setTitle: async (t) => { shown.title = t; } };
  await showKey(a, "data:k");
  assert.deepEqual(shown, { image: "data:k", title: "" });
  await showText(a, "Offline");
  assert.deepEqual(shown, { image: "", title: "Offline" });
});

test("the skill to take comes from the real skill levels", async () => {
  const { nextSkill } = await loadTs("src/actions/skill-order.ts", {
    "@elgato/streamdeck": SDK, "data-dragon": dataDragonStub(), "game-client": "export const gameClient = {};", "game-mode": "export const gameMode = {};",
    "lcu-api": "export const lcuApi = {};", "lcu-connector": "export const lcuConnector = {};", "champion-stats": "export const championStats = {}; export class ChampionStats {}", "build-extras": "export const buildExtras = {};",
  });
  const order = "132114121422433"; // Q E W Q Q R Q W Q R W W R E E
  const at = (level, Q, W, E, R) => nextSkill(order, { level, abilities: { Q: { abilityLevel: Q }, W: { abilityLevel: W }, E: { abilityLevel: E }, R: { abilityLevel: R } } });
  assert.equal(at(1, 0, 0, 0, 0), "Q", "the first point is still to spend");
  assert.equal(at(6, 3, 1, 1, 0), "R", "level 6, point not spent yet");
  assert.equal(at(6, 3, 1, 1, 1), "Q", "spent: the next one");
  assert.equal(at(6, 2, 2, 1, 1), "Q", "another order was followed: catch up");
  assert.equal(at(15, 5, 4, 3, 3), null);
  assert.equal(nextSkill(order, { level: 6 }), "Q", "without skill levels, the champion level");
});
