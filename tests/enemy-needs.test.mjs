import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";

// The real game (patch 16.24) in which Comp Check told a Swain to buy armor penetration
const ITEMS = {
  3116: ["Rylai", 2600, ["Health", "SpellDamage"]], 1058: ["Rod", 1200, ["SpellDamage"]], 3157: ["Zhonya", 3250, ["Armor", "SpellDamage"]],
  3035: ["Last Whisper", 1450, ["Damage", "ArmorPenetration"]], 3031: ["Infinity Edge", 3500, ["Damage"]],
  3075: ["Thornmail", 2450, ["Armor", "Health"]], 6664: ["Hollow Radiance", 2800, ["SpellBlock", "Health"]],
  6665: ["Jak'Sho", 3200, ["Armor", "SpellBlock", "Health"]],
};
const CLASS = { Swain: "ap", Jinx: "ad", Taric: "mixed", Sion: "mixed", Rammus: "mixed", Galio: "ap", Tristana: "ad" };
const { readEnemyNeeds } = await loadTs("src/services/enemy-needs.ts", {
  "data-dragon": `const I = ${JSON.stringify(ITEMS)}; export const dataDragon = {
    getItem: (id) => I[id] && { tags: I[id][2], description: "" }, getItemCost: (id) => I[id]?.[1] ?? 0, getChampionByName: (id) => ({ id }) };`,
  "champion-stats": `const C = ${JSON.stringify(CLASS)}; export const getDamageType = (c) => C[c.id];`,
});
const p = (championName, items = [], kills = 0, deaths = 0) => ({ championName, items: items.map((itemID) => ({ itemID })), scores: { kills, deaths } });
const ARMORED = [p("Sion", [6664, 6665]), p("Rammus", [3075]), p("Galio", [3157, 6664]), p("Taric", [6665, 3075]), p("Tristana", [3031], 3, 3)];
const needs = (me, enemies = ARMORED, style) => readEnemyNeeds(me, enemies, style).map((n) => n.need);

test("penetration only for the damage the player deals", () => {
  assert.deepEqual(needs(p("Swain", [3116, 1058])), ["magicpen"]);
  assert.deepEqual(needs(p("Swain")), ["magicpen"], "before any item, by class");
  assert.deepEqual(needs(p("Jinx", [3031])), ["armorpen"]);
  assert.deepEqual(needs(p("Taric")), [], "damage unknown: no penetration at all");
});

test("the style really followed goes before the class", () => {
  assert.deepEqual(needs(p("Taric"), ARMORED, "ap"), ["magicpen"]);
  assert.deepEqual(needs(p("Swain"), ARMORED, "ad"), ["armorpen"]);
});

test("a need already answered by a finished item is not repeated", () => {
  const fed = [p("Tristana", [3031], 15, 4)];
  assert.deepEqual(needs(p("Swain", [3116]), fed), ["armor"]);
  assert.deepEqual(needs(p("Swain", [3157]), fed), []);
});
