import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { STREAMDECK, DISK_CACHE, THROTTLED_FETCH, dataDragonStub } from "./helpers/stubs.mjs";

const { parseBuildFull, orderOf, buildExtras } = await loadTs("src/services/build-extras.ts", {
  "@elgato/streamdeck": STREAMDECK, "disk-cache": DISK_CACHE, "lolalytics-throttle": THROTTLED_FETCH, "data-dragon": dataDragonStub,
});

// Yorick top, patch 16.24 (trimmed)
const yorick = {
  skillOrder: [["QWE", 51.9, 9.8, 11979], ["QEW", 51.1, 84, 102839], ["WEQ", 48.7, 0.1, 117]],
  skill15: [[132114131343322, 53.5, 56.7, 59035], [132114121242233, 52.7, 2.6, 2715]],
  startSet: [["1120_2003", 51.64, 27.23, 33653], ["1054_2003_2003", 50.95, 50.15, 61980]],
  boots: [[3047, 50.89, 54.4, 6000, 13], [3111, 52.34, 23.16, 2000, 15], [1001, 40, 4, 9000, 8], [9999, 43, 1, 9000, 0], [2422, 48, 1, 9000, 0]],
  spells: [["4_14", 52.44, 30.65, 37859], ["4_12", 50.16, 51.58, 63714], ["4_11", 50, 0.1, 300]],
};

test("the max order is read from a level sequence", () => {
  assert.equal(orderOf(132114131343322), "QEW");
  assert.equal(orderOf(132114121242233), "QWE");
  assert.equal(orderOf(312334323242211), "EWQ");
  assert.equal(orderOf(312114131343322), "QEW", "E first at level 1 is not E max");
});

test("the most played order comes first, with its own win rate", () => {
  const { skills } = parseBuildFull(yorick, "top");
  assert.equal(skills.length, 1, "QWE's 0.8 point gain is within the noise");
  assert.deepEqual([skills[0].order, skills[0].sequence, skills[0].winRate], ["QEW", 132114131343322, 51.1], "51.1, not the 53.5 of games that reached level 15");
});

test("a really better order is offered second, a rare one is not", () => {
  const with_ = (wr, pr, n) => parseBuildFull({ ...yorick, skillOrder: [["QEW", 51.1, 84, 102839], ["QWE", wr, pr, n]] }, "top").skills.map((s) => s.order);
  assert.deepEqual(with_(53.5, 9.8, 11979), ["QEW", "QWE"]);
  assert.deepEqual(with_(58, 1, 11979), ["QEW"], "under 3% of games");
});

test("Smite belongs to the jungle and only there", () => {
  assert.deepEqual(parseBuildFull(yorick, "top").spells, [4, 12]);
  assert.deepEqual(parseBuildFull(yorick, "jungle").spells, [4, 11]);
  assert.equal(parseBuildFull({ spells: [["4_11", 50, 99, 9000]] }, "top").spells, null);
});

test("unusable payloads give nothing rather than something wrong", () => {
  assert.deepEqual(parseBuildFull({}, "top"), { skills: [], spells: null, start: [], boots: {}, games: 0 });
  assert.deepEqual(parseBuildFull({ skillOrder: [["QQE", 50, 90, 9000]], skill15: yorick.skill15 }, "top").skills, []);
  assert.deepEqual(parseBuildFull({ skillOrder: [["QEW", 50, 90, 50]], skill15: yorick.skill15 }, "top").skills, [], "too few games");
});

test("two actions asking at once share one request, then the cache", async () => {
  let calls = 0;
  globalThis.__fetch = async () => { calls++; return { ...yorick, n: 50000 }; };
  const [a, b] = await Promise.all([buildExtras.get("yorick", "top"), buildExtras.get("yorick", "top")]);
  await buildExtras.get("yorick", "top");
  assert.equal(calls, 1);
  assert.equal(a.skills[0].order, b.skills[0].order);
  globalThis.__fetch = async () => ({ status: 4044 });
  assert.equal(await buildExtras.get("nobody", "top"), null);
});

test("starting items are the most played ones, with both potions", () => {
  assert.deepEqual(parseBuildFull(yorick, "top").start, [1054, 2003, 2003]);
  assert.deepEqual(parseBuildFull({ startSet: [["1055", 50, 1, 20]] }, "top").start, [], "too few games");
});

test("boots shares only count finished boots", () => {
  assert.deepEqual(parseBuildFull(yorick, "top").boots, { 3047: 0.75, 3111: 0.25 });
});
