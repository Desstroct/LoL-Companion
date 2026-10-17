#!/usr/bin/env node
/**
 * Records the real API payloads the test suite runs on, so the tests need no network.
 *
 *   node scripts/record-fixtures.mjs
 *
 * Writes tests/fixtures/*.json (trimmed to what the tests use). The fixtures are PINNED: the tests assert
 * facts about these exact payloads (e.g. Jinx's two rune pages cover the same games). Re-recording on a new
 * patch is a manual act and may require updating those expectations; that is the point, a change in the
 * data the plugin relies on should be noticed, not absorbed.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "tests", "fixtures");
fs.mkdirSync(OUT, { recursive: true });
const save = (name, data) => {
  const text = JSON.stringify(data);
  fs.writeFileSync(path.join(OUT, name), text);
  console.log(`  ${name.padEnd(34)} ${(text.length / 1024).toFixed(1)} KB`);
};
const getJson = async (url) => (await fetch(url)).json();
const LOLA = "https://a1.lolalytics.com/mega/?";
const PATCH = "16.20";
const q = (ep, c, lane) => `${LOLA}ep=${ep}&v=1&patch=${PATCH}&c=${c}&lane=${lane}&tier=emerald_plus&queue=ranked&region=all`;

console.log("Data Dragon");
const version = (await getJson("https://ddragon.leagueoflegends.com/api/versions.json"))[0];
const dd = (file) => getJson(`https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/${file}`);
const champs = Object.values((await dd("champion.json")).data).map((c) => ({
  id: c.id, key: c.key, name: c.name, tags: c.tags, info: { defense: c.info.defense, magic: c.info.magic },
}));
save("champions.json", { version, champions: champs });

console.log("Lolalytics build-itemset (top entries per set)");
const itemSets = {};
const trim = (sets, n = 120) => Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, [...v].sort((a, b) => b[1] - a[1]).slice(0, n)]));
for (const [c, lane] of [["ahri", "middle"], ["jinx", "bottom"], ["darius", "top"]]) {
  itemSets[`${c}-${lane}`] = trim((await getJson(q("build-itemset", c, lane))).itemSets);
}
save("itemsets.json", itemSets);

console.log("Data Dragon items (only the ones the tests touch)");
const allItems = (await dd("item.json")).data;
const wanted = new Set();
for (const sets of Object.values(itemSets)) for (const entries of Object.values(sets)) for (const [ids] of entries) ids.split("_").forEach((i) => wanted.add(i));
const byName = (n) => Object.entries(allItems).find(([id, it]) => it.name === n && Number(id) < 200000)?.[0];
for (const n of ["Thornmail", "Force of Nature", "Bloodthirster", "Mortal Reminder", "Morellonomicon", "Guardian Angel", "Rabadon's Deathcap", "Lord Dominik's Regards", "Void Staff", "Executioner's Calling", "Doran's Ring", "Doran's Blade", "Amplifying Tome", "Health Potion"]) {
  const id = byName(n);
  if (id) wanted.add(id);
}
for (const [id, it] of Object.entries(allItems)) if (it.tags?.includes("Boots") && Number(id) < 200000) wanted.add(id);
const anti = (d) => { const m = d.replace(/<[^>]+>/g, " ").match(/[^.]*grievous wounds[^.]*\./i); return m ? m[0].trim() : ""; };
const items = {};
for (const id of wanted) {
  const it = allItems[id];
  if (!it) continue;
  items[id] = {
    name: it.name, tags: it.tags ?? [], gold: it.gold, into: it.into ?? [], maps: { 11: it.maps?.["11"] === true },
    // The tests only care whether an item mentions Grievous Wounds: keep that sentence, drop the rest
    description: anti(it.description ?? ""),
  };
}
save("items.json", { version, items });

console.log("Lolalytics counters / tier / runes");
save("counters-darius-top.json", await getJson(`${LOLA}ep=counter&p=d&v=1&patch=${PATCH}&c=darius&lane=top&tier=emerald_plus&queue=420&region=all`));
const tier = await getJson(`${LOLA}ep=tier&v=1&patch=${PATCH}&lane=middle&tier=emerald_plus&queue=ranked&region=all`);
save("tier-middle.json", { tier: Object.fromEntries(Object.entries(tier.tier).map(([k, b]) => [k, { lane: { middle: { cid: Object.fromEntries(Object.entries(b.lane?.middle?.cid ?? {}).slice(0, 60)) } } }])) });
const runes = {};
for (const [c, lane] of [["jinx", "bottom"], ["shaco", "jungle"], ["yasuo", "middle"], ["ahri", "middle"]]) {
  const j = await getJson(q("rune", c, lane));
  runes[`${c}-${lane}`] = { header: j.header, summary: { runes: j.summary.runes } };
}
save("runes.json", runes);
console.log("\nDone. Patch", PATCH, "- Data Dragon", version);
