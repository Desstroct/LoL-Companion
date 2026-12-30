import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { STREAMDECK, DISK_CACHE, dataDragonStub, champKey } from "./helpers/stubs.mjs";

const { coachInsights, chanceOf, clearlyLosing, mergeGames, lossesInARow } = await loadTs("src/services/insights.ts");

/** Same draws at every run. */
function random(seed) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const HOUR = 3600_000;
/** `win(i, champion, previous)` decides each game; three games an evening, three champions. */
function season(n, rnd, win = () => rnd() < 0.5) {
  const games = [];
  for (let i = 0; i < n; i++) {
    const champion = rnd() < 0.5 ? 1 : rnd() < 0.6 ? 2 : 3;
    games.push({ id: i, at: Math.floor(i / 3) * 24 * HOUR + (i % 3) * HOUR, duration: (20 + rnd() * 22) * 60, champion, win: win(i, champion, games[i - 1]) });
  }
  return games;
}
const name = (id) => `C${id}`;
const labels = (games) => coachInsights(games, name).map((i) => i.label);
const FACTS = ["FORM", "MOST PLAYED"];

for (const n of [60, 300]) {
  test(`a player winning on coin flips is told of a pattern less than 5% of the time (${n} games)`, () => {
    const rnd = random(n);
    let claims = 0;
    for (let i = 0; i < 1000; i++) if (!labels(season(n, rnd)).includes("PATTERNS")) claims++;
    assert.ok(claims < 50, `${claims} of 1000`);
  });
}

test("a real and large difference is found and said", () => {
  const rnd = random(7);
  const strong = season(200, rnd, (i, c) => rnd() < (c === 1 ? 0.7 : 0.35));
  assert.ok(labels(strong).includes("STRONG ON"));
  assert.match(coachInsights(strong, name).find((i) => i.label === "STRONG ON").value, /^C1 \d+%$/);
  const tilted = season(300, rnd, (i, c, before) => (i % 3 === 0 || before.win ? rnd() < 0.65 : rnd() < 0.25));
  const tilt = coachInsights(tilted, name).find((i) => i.label === "AFTER A LOSS");
  assert.match(tilt.detail, /pause/);
});

test("a loss of the day before is not what the next game follows", () => {
  // Losses come in series, but every game is on its own day
  const games = Array.from({ length: 80 }, (_, i) => ({ id: i, at: i * 24 * HOUR, duration: 1800, champion: 1, win: i % 10 < 5 }));
  assert.ok(!labels(games).includes("AFTER A LOSS"));
});

test("facts come first and in grey, small samples are called too early", () => {
  const few = coachInsights(season(12, random(1), () => true), name);
  assert.deepEqual(few.map((i) => i.label), [...FACTS, "PATTERNS"]);
  assert.equal(few[0].value, "10W 0L");
  assert.equal(few[2].value, "Too early");
  assert.equal(new Set(few.map((i) => i.color)).size, 1);
  assert.deepEqual(coachInsights([], name), []);
  assert.equal(coachInsights([...season(3, random(1), () => true), { id: 9, at: 9e12, duration: 200, champion: 1, win: false }], name)[0].value, "3W 0L", "a remake is not a loss");
});

test("the probability is Fisher's exact test", () => {
  assert.ok(Math.abs(chanceOf({ games: 4, wins: 3 }, { games: 4, wins: 1 }) - 0.485714) < 1e-5);
  assert.ok(chanceOf({ games: 20, wins: 10 }, { games: 20, wins: 10 }) > 0.999);
});

test("a champion is marked as losing to only when luck does not explain it", () => {
  assert.deepEqual([[3, 0], [3, 1], [6, 0], [10, 2]].map(([games, wins]) => clearlyLosing({ games, wins })), [false, false, false, false]);
  assert.deepEqual([[7, 0], [10, 0], [14, 2]].map(([games, wins]) => clearlyLosing({ games, wins })), [true, true, true]);
});

test("games are kept once each, the oldest leave first", () => {
  const g = (id) => ({ id, at: id, duration: 1800, champion: 1, win: true });
  assert.deepEqual(mergeGames([g(1), g(2)], [g(3), g(2)]).map((x) => x.id), [1, 2, 3]);
  assert.deepEqual(mergeGames([g(1), g(2)], [g(3)], 2).map((x) => x.id), [2, 3]);
});

// ── The profile on a simulated client ──
const lcu = globalThis.__lcu = {};
const { PlayerProfile } = await loadTs("src/services/player-profile.ts", {
  "@elgato/streamdeck": STREAMDECK, "disk-cache": DISK_CACHE, "data-dragon": dataDragonStub,
  "game-mode": "export const gameMode = { getPhase: () => globalThis.__lcu.phase ?? 'None' };",
  "lcu-api": `export const lcuApi = {
  getCurrentSummoner: async () => ({ puuid: globalThis.__lcu.me }),
  getChampionMastery: async () => globalThis.__lcu.mastery,
  getCurrentRankedStats: async () => globalThis.__lcu.ranked ?? null,
  get: async (url) => (url.includes("/matches") ? { games: { games: globalThis.__lcu.matches } } : null),
};`,
});
const match = (id, champion, win = true) => ({ gameId: id, gameCreation: id * HOUR, gameDuration: 1800, queueId: 420, participants: [{ championId: Number(champKey(champion)), stats: { win } }] });

test("your champions: 5 recent games, or 50k mastery still in use", async () => {
  const mastery = { Jinx: 1000, Ahri: 60_000, Lux: 300_000, Darius: 30_000 };
  Object.assign(lcu, { me: "A", mastery: Object.entries(mastery).map(([n, p]) => ({ championId: Number(champKey(n)), championPoints: p })) });
  lcu.matches = [1, 2, 3, 4, 5].map((i) => match(i, "Jinx")).concat(match(6, "Ahri"), [7, 8, 9, 10].map((i) => match(i, "Darius")));
  const profile = new PlayerProfile();
  await profile.refresh();
  const own = (n) => profile.getBonusMap().get(champKey(n)).comfort;
  assert.deepEqual(["Jinx", "Ahri", "Lux", "Darius"].map(own), [true, true, false, false]);
});

test("the games the client no longer lists are still counted, for each account apart", async () => {
  const profile = new PlayerProfile();
  const played = () => profile.getInsights().find((i) => i.label === "MOST PLAYED").detail;
  lcu.matches = [1, 2, 3].map((i) => match(i, "Jinx"));
  await profile.refresh();
  lcu.matches = [3, 4, 5].map((i) => match(i, "Jinx"));
  await profile.refresh();
  assert.equal(played(), "5 of 5 games");
  lcu.me = "B";
  lcu.matches = [match(9, "Jinx")];
  await profile.refresh();
  assert.equal(played(), "1 of 1 games");
});

test("losses in a row stop at a win, at a long break and at a remake that is no loss", () => {
  const now = 100 * HOUR;
  const g = (hoursAgo, win, duration = 1800) => ({ id: hoursAgo, at: now - hoursAgo * HOUR, duration, champion: 1, win });
  assert.equal(lossesInARow([g(4, true), g(3, false), g(2, false), g(1, false)], now), 3);
  assert.equal(lossesInARow([g(9, false), g(2, false), g(1, false)], now), 2, "the one of this morning is another session");
  assert.equal(lossesInARow([g(2, false), g(1.5, true, 200), g(1, false)], now), 2);
  assert.equal(lossesInARow([g(2, false), g(1, true)], now), 0);
  assert.equal(lossesInARow([g(6, false), g(5, false), g(4, false)], now), 0, "the break has been taken");
  assert.equal(lossesInARow([], now), 0);
});

test("the statistics follow the rank up to Gold, solo queue first", async () => {
  const profile = new PlayerProfile();
  const tierFor = async (solo, flex) => { lcu.ranked = { queueMap: { RANKED_SOLO_5x5: { tier: solo }, RANKED_FLEX_SR: { tier: flex } } }; await profile.refresh(); return profile.getStatsTier(); };
  assert.equal(await tierFor("GOLD", "BRONZE"), "gold");
  assert.equal(await tierFor("", "BRONZE"), "bronze");
  assert.equal(await tierFor("PLATINUM", "IRON"), "emerald_plus");
  assert.equal(await tierFor("NONE", ""), "emerald_plus");
  profile.setTier("iron");
  profile.invalidate();
  assert.equal(profile.tier, "emerald_plus", "another account may log in");
});

test("after a game the history is looked at more often, until the game is in it", async () => {
  const profile = new PlayerProfile();
  lcu.matches = [match(1, "Jinx")];
  await profile.refresh();
  const poll = async (secondsLater) => { profile.fetchedAt = Date.now() - secondsLater * 1000; const v = profile.getVersion(); profile.getGames(); await profile.refreshPromise; return profile.getVersion() > v; };
  assert.equal(await poll(60), false);
  lcu.phase = "InProgress";
  assert.equal(await poll(1000), false, "nothing new during a game");
  lcu.phase = "EndOfGame";
  assert.equal(await poll(60), true);
  assert.equal(await poll(60), true, "still not listed");
  lcu.matches.push(match(2, "Jinx"));
  assert.equal(await poll(60), true);
  assert.equal(await poll(60), false, "it arrived");
  assert.equal(profile.getGames().games.length, 2);
});
