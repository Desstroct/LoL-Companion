// The dials: every field of the actions placed in one drawing the Stream Deck really renders.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { loadTs } from "./helpers/load.mjs";
import { picturesOf, wordsOf } from "./helpers/actions.mjs";

const { dialImage, openDial, showDial } = await loadTs("src/services/dial-image.ts");
const svg = (i) => Buffer.from(i.split(",")[1], "base64").toString();
const words = (view, fields) => wordsOf(dialImage(view, fields)).split("\n");
const c = (value, color) => ({ value, color });
const item = { item_icon: "data:i", title: c("NEXT 3/6·AP·35%", "#FFD700"), item_name: "Zhonya's Hourglass", cost_text: "3.2k | 1.3k", gold_bar: { value: 40 }, part_icon: "" };

test("the lane of the runes is always readable, whoever the champion is", () => {
  const f = { keystone_icon: "data:k", title: "Heimerdinger·MID", rune_name: c("Summon Aery", "#FFFFFF"), rune_info: "Pop 51.9%", spell1_icon: "data:a", spell2_icon: "data:b" };
  assert.match(words("auto-rune", { ...f, status_text: c("Tap", "#E67E22") })[0], /^MID · Heimer/);
  assert.equal(words("auto-rune", { ...f, status_text: c("Tap", "#E67E22") })[1], "TAP");
  const applied = (color) => words("auto-rune", { ...f, rune_name: c("Summon Aery", "#2ECC71"), status_text: c("✓", color) });
  assert.equal(applied("#2ECC71").at(-1), "APPLIED");
  assert.equal(applied("#F1C40F").at(-1), "RUNES ONLY", "the client refused the spells");
  assert.ok(!words("auto-rune", f).includes("APPLIED"));
  assert.equal(words("auto-rune", { ...f, status_text: c("≈", "#888888") })[1], "SAME");
  assert.deepEqual(picturesOf(dialImage("auto-rune", f)), ["data:k", "data:a", "data:b"]);
});

test("Best Item: buy, buy a part, or gold missing", () => {
  assert.ok(words("best-item", { ...item, status_text: "BUY NOW!" }).includes("BUY 3.2k"));
  const part = dialImage("best-item", { ...item, status_text: "Now: Needles… 1.2k", part_icon: "data:p" });
  assert.ok(wordsOf(part).includes("Part 1.2k"));
  assert.deepEqual(picturesOf(part), ["data:i", "data:p"]);
  assert.ok(words("best-item", { ...item, status_text: "Need 1.9k" }).includes("Need 1.9k"));
  assert.match(svg(dialImage("best-item", { ...item, title: c("NEXT 1/6·LOW DATA", "#E67E22"), status_text: "Need 1k" })), /fill="#FFB547"[^>]*>NEXT 1\/6·LOW DATA/);
});

test("three champions: whole names, and the message when there is none", () => {
  const three = (name) => ({ title: "Smart · TOP · Yours 1/1", champ1_icon: "data:1", champ1_name: name, champ1_wr: c("TRY 57%", "#FFFFFF"), champ2_icon: "", champ2_name: "", champ2_wr: "" });
  for (const n of ["Heimerdinger", "Twisted Fate", "Aurelion Sol", "Mordekaiser", "Fiddlesticks", "Miss Fortune"]) assert.deepEqual(words("smart-pick", three(`★${n}`)).slice(1), [n, "TRY 57%"]);
  assert.deepEqual(words("smart-pick", { title: "Smart Pick", champ1_icon: "", champ2_name: "Set role" }), ["Smart Pick", "Set role"]);
  assert.ok(words("smart-pick", { ...three("Zed"), champ1_wr: c("48%·1.8%!", "#95A5A6") }).join("|").endsWith("48%|1.8%!"));
});

test("headings are whole next to their corner, emoji are left out", () => {
  assert.deepEqual(words("coach-insights", { insight_label: "LAST GAME · GOLD AT 15", insight_value: c("+981g · Mordekaiser", "#2ECC71"), insight_detail: "112 CS", page_text: "1/4" }), ["LAST GAME · GOLD AT 15", "1/4", "+981g · Mordekaiser", "112 CS"]);
  assert.deepEqual(words("death-timer", { status_text: c("🛒 1.3k", "#FFD700"), timer_text: "24s", respawn_bar: { value: 40, bar_fill_c: "#E74C3C" } }), ["DEAD", "24s", "Shop 1.3k"]);
  assert.deepEqual(words("session-stats", { rank_icon: "", lp_text: "-41 LP", record_text: "2W 4L", streak_text: c("💀 3L", "#E74C3C"), champ_text: c("Take a break?", "#E74C3C") }), ["TAKE A BREAK?", "-41 LP", "2W 4L · 3L"]);
  assert.deepEqual(words("comp-check", { ally_text: "You: 4AP", enemy_text: "Foe: 3AD", advice_text: c("→ Anti-heal: Soraka", "#F1C40F") }), ["TEAMS", "Anti-heal: Soraka", "Foe: 3AD   You: 4AP"]);
});

test("every view survives a message alone, with one font and no clip path", () => {
  for (const view of ["smart-pick", "auto-rune", "best-item", "skill-order", "lane-intel", "lobby-scanner", "comp-check", "coach-insights", "data-status", "kda-tracker", "lp-tracker", "session-stats", "death-timer"]) {
    const s = svg(dialImage(view, {}));
    assert.match(s, /^<svg [^>]*width="200" height="100"/, view);
    assert.doesNotMatch(s, /undefined|NaN|clip|font-family="[^"]*,/, view);
  }
});

test("a partial update keeps the rest, a dial that appears again starts clean", async () => {
  let canvas;
  const a = { id: "d", setFeedback: async (f) => { canvas = f.canvas; } };
  await showDial(a, "best-item", { ...item, status_text: "Need 1k" });
  await showDial(a, "best-item", { item_name: "No data" });
  assert.match(wordsOf(canvas), /No data/);
  assert.match(wordsOf(canvas), /NEXT 3\/6/);
  openDial(a);
  await showDial(a, "best-item", { item_name: "Waiting..." });
  assert.equal(wordsOf(canvas), "Waiting...");
});

test("the manifest and the actions all use the drawn layout", () => {
  const manifest = JSON.parse(fs.readFileSync("com.desstroct.lol-api.sdPlugin/manifest.json", "utf8"));
  const layouts = manifest.Actions.filter((x) => x.Encoder).map((x) => x.Encoder.layout);
  assert.equal(layouts.length, 13);
  assert.ok(layouts.every((l) => l === "layouts/canvas.json"));
  const canvas = JSON.parse(fs.readFileSync("com.desstroct.lol-api.sdPlugin/layouts/canvas.json", "utf8"));
  assert.deepEqual(canvas.items.map((i) => [i.key, i.type, i.rect]), [["canvas", "pixmap", [0, 0, 200, 100]]]);
  for (const f of fs.readdirSync("src/actions")) assert.doesNotMatch(fs.readFileSync(`src/actions/${f}`, "utf8"), /\.setFeedback\(/, f);
});
