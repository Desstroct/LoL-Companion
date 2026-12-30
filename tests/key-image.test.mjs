// The drawn keys: two lines, readable sizes, names that survive.
import test from "node:test";
import assert from "node:assert/strict";
import { loadTs, fixture } from "./helpers/load.mjs";
import { dataDragonStub } from "./helpers/stubs.mjs";
import { SDK, picturesOf, wordsOf } from "./helpers/actions.mjs";

const { photoKey, textKey, shortName, showKey, showText, KEY } = await loadTs("src/services/key-image.ts");
const svg = (image) => Buffer.from(image.split(",")[1], "base64").toString();
const sizes = (image) => [...svg(image).matchAll(/font-size="([\d.]+)"/g)].map((m) => Number(m[1]));

const key = (o) => photoKey({ art: "data:x", word: "PICK", color: KEY.good, ...o });

test("every champion name is written in 17 px or more, and stays recognisable", () => {
  const names = ["Aurelion Sol", "Twisted Fate", "Miss Fortune", "Renata Glasc", "Nunu & Willump", "Mordekaiser", "Heimerdinger", "Kog'Maw", "Dr. Mundo", "Cassiopeia", "Fiddlesticks", "Tahm Kench", "Jarvan IV"];
  for (const name of names) {
    const image = key({ sign: "ban", name });
    assert.ok(Math.min(...sizes(image)) >= 17, `${name}: ${sizes(image)}`);
    assert.equal(wordsOf(image), `PICK\n${name.split(" & ")[0]}`, "whole");
  }
  assert.equal(shortName("Nunu & Willump"), "Nunu");
  assert.equal(shortName("Rylai's Crystal Scepter"), "Rylai's C.");
  assert.match(shortName("Blade of The Ruined King"), /^Blade of.*…$/);
  assert.match(shortName("Abcdefghijklmnopqrstuvwxyz"), /^Abcdefgh.*…$/);
});

test("no state, figure or heading is cut", () => {
  for (const word of ["PICK", "TRY", "RISKY", "BAN", "DONE", "RUNES", "TAP", "AUTO", "BUY", "PART", "NEED", "START", "OWNED", "BEHIND", "AHEAD", "EVEN", "DEAD", "ALIVE", "LAST", "FLEX", "1212g", "JGL", "6/6"]) assert.equal(wordsOf(key({ word })), word);
  for (const big of ["100%", "-12.5k", "+1.2k", "-650g", "+12 CS", "120s", "BEST", "MID"]) {
    assert.equal(wordsOf(key({ big })), `${big}\nPICK`);
    assert.ok(sizes(key({ big }))[0] >= 20, big);
  }
  for (const head of ["SESSION", "BREAK?", "MAX ORDER", "OLD DATA", "GOLD @15", "STRONG ON", "WEAKER ON", "MOST USED", "AFTER LOSS", "BETTER IN", "PATTERNS", "TAKE A"]) assert.equal(wordsOf(textKey({ head, main: "", sub: "", color: KEY.good })), `${head}\n`);
  for (const main of ["ANTI-HEAL", "ARMOR PEN", "MAGIC PEN", "Grandmaster", "12/10/25", "None clear", "Q E W", "Shop 12.5k", "Lv 18 v 17", "Stormraider", "Electrocute", "Lethal Tempo", "First Strike", "vs 3AP 2AD"]) assert.equal(shortName(main, 124), main);
  assert.equal(wordsOf(key({ name: "Platinum III", aside: { text: "-118", color: KEY.bad } })), "PICK\nPlatinum III\n-118");
});

test("only what the Stream Deck really draws: one font, no clip path", () => {
  // Qt ignores clip paths and takes "A, B" for one unknown font, which it replaces by a wide one: names were cut
  for (const image of [key({ big: "53%", name: "Sett" }), key({ sign: "check", kind: "rune", paid: 40, goal: "data:g" }), textKey({ head: "NEXT", main: "Q", sub: "", letters: ["Q", "E", "W"], color: KEY.even })]) {
    assert.doesNotMatch(svg(image), /clip|filter|mask|font-stretch/i);
    const fonts = [...svg(image).matchAll(/font-family="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(fonts.length > 0 || image.includes("svg") && !svg(image).includes("<text"));
    assert.ok(fonts.every((f) => f && !f.includes(",")), String(fonts));
  }
});

test("text is escaped, and the picture is covered under every text", () => {
  const image = key({ big: "9", word: "A<B", name: "Kog'Maw & \"x\"" });
  assert.match(svg(image), /A&lt;B/);
  assert.doesNotMatch(svg(image), /A<B/);
  const s = svg(image);
  assert.ok(s.indexOf("<image") < s.indexOf('<path d="M0 0H101L75 92H0z"') && s.indexOf('<path d="M0 0H101L75 92H0z"') < s.indexOf("<text"));
  assert.deepEqual(picturesOf(image), ["data:x"]);
});

test("missing pictures leave the words; the part and its goal are both shown", () => {
  assert.equal(wordsOf(key({ art: null, word: "BAN", name: "Yone" })), "BAN\nYone");
  assert.deepEqual(picturesOf(key({ art: null })), []);
  assert.deepEqual(picturesOf(key({ paid: 40, goal: "data:g" })), ["data:x", "data:g"]);
  assert.equal(picturesOf(key({ small: ["a", null, "b", "c", "d"] })).length, 4);
  assert.match(svg(key({ paid: 250 })), /width="124.0"/, "never past the end of the bar");
  assert.equal(wordsOf(textKey({ head: "NEXT", main: "Q", sub: "", letters: ["Q", "E", "W"], color: KEY.even })), "NEXT\nQ\nQ\nE\nW");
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
