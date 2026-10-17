import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";

const { summarizeForm, formatForm, formColor } = await loadTs("src/services/match-form.ts");
const { duelRecord, formatDuel, isFed } = await loadTs("src/services/lane-events.ts");

// ───────────── match-form ─────────────
const g = (win, i, queueId = 420, championId = 1) => ({ gameCreation: 1000 - i, queueId, championId, win });
const label = (games, champ) => { const f = summarizeForm(games, champ); return f ? `${formatForm(f, champ > 0)} ${formColor(f)}` : null; };

test("form: last 10 games, streak, and games on the picked champion", () => {
  assert.equal(label([1, 1, 1, 1, 0, 1, 1, 0, 0, 1].map((w, i) => g(!!w, i, 420, 5)), 5), "7-3 · W4 · pick 10g #2ECC71");
  assert.equal(label([0, 0, 0, 1, 0, 0, 1, 0, 0, 0].map((w, i) => g(!!w, i)), 0), "2-8 · L3 #E74C3C");
  assert.equal(label([1, 0, 1, 0, 1, 0].map((w, i) => g(!!w, i)), 0), "3-3 #AAAAAA");
  assert.equal(label([1, 0, 1, 0, 1, 0].map((w, i) => g(!!w, i, 420, 9)), 77), "3-3 · pick 0g #AAAAAA", "a champion never played");
});

test("form: fewer than three Summoner's Rift games is not a form", () => {
  assert.equal(summarizeForm([g(true, 0), g(false, 1)]), null);
});

test("form: ARAM, Swiftplay and Arena games do not count", () => {
  assert.equal(summarizeForm([450, 480, 1700, 2400].map((q, i) => g(true, i, q))), null);
});

test("form: a record is only coloured from five games", () => {
  assert.equal(formColor(summarizeForm([g(false, 0), g(false, 1), g(false, 2), g(false, 3)])), "#AAAAAA", "0-4 is just a label");
  assert.equal(formColor(summarizeForm([0, 1, 2, 3, 4].map((i) => g(false, i)))), "#E74C3C");
});

// ───────────── lane-events ─────────────
const P = (name, champ, team, extra = {}) => ({ riotIdGameName: name, summonerName: name, riotId: name + "#EUW", championName: champ, isBot: false, team, scores: { kills: 0, deaths: 0 }, ...extra });
const me = P("Desstroct", "Shaco", "ORDER"), foe = P("ZedMain", "Zed", "CHAOS"), third = P("Third", "Ahri", "CHAOS"), mate = P("Mate", "Lux", "ORDER");
const all = [me, foe, third, mate];
const K = (killer, victim, assisters = []) => ({ EventName: "ChampionKill", KillerName: killer, VictimName: victim, Assisters: assisters });

test("duel: direct kills between you and your lane opponent, whichever name format the feed uses", () => {
  let d = duelRecord([K("Desstroct", "ZedMain"), K("ZedMain", "Desstroct"), K("ZedMain", "Desstroct")], me, foe, all);
  assert.deepEqual([d.myKills, d.foeKills, formatDuel(d)], [1, 2, "1-2"]);
  d = duelRecord([K("Desstroct#EUW", "ZedMain#EUW"), K("zedmain#euw", "DESSTROCT#EUW")], me, foe, all);
  assert.deepEqual([d.myKills, d.foeKills], [1, 1], "name#tag and case");
});

test("duel: kills involving other players, assists and other events are not counted", () => {
  assert.deepEqual(
    (({ myKills, foeKills, totalKills }) => [myKills, foeKills, totalKills])(duelRecord([K("Third", "Desstroct"), K("Desstroct", "Mate"), K("Mate", "ZedMain")], me, foe, all)),
    [0, 0, 3],
  );
  assert.deepEqual((({ myKills, foeKills }) => [myKills, foeKills])(duelRecord([K("Mate", "ZedMain", ["Desstroct"]), K("Third", "Desstroct", ["ZedMain"])], me, foe, all)), [0, 0]);
  const other = [{ EventName: "TurretKilled", KillerName: "Desstroct", VictimName: "Turret_T2" }, { EventName: "DragonKill", KillerName: "ZedMain" }, { EventName: "ChampionKill" }];
  assert.equal(duelRecord(other, me, foe, all).totalKills, 0);
});

test("duel: bots are matched by champion name, humans never are", () => {
  const botMe = P("Bot1", "Shaco", "ORDER", { isBot: true, summonerName: "Shaco", riotId: "" });
  const botFoe = P("Bot2", "Zed", "CHAOS", { isBot: true, summonerName: "Zed", riotId: "" });
  const d = duelRecord([K("Shaco", "Zed"), K("Zed", "Shaco")], botMe, botFoe, [botMe, botFoe]);
  assert.deepEqual([d.myKills, d.foeKills], [1, 1]);
  const rival = P("Rival", "Zed", "CHAOS");
  const trap = P("Zed", "Lux", "CHAOS"); // a human whose nickname is a champion name
  assert.deepEqual((({ myKills, foeKills }) => [myKills, foeKills])(duelRecord([K("Zed", "Desstroct")], me, rival, [me, rival, trap])), [0, 0]);
});

test("duel: an unexpected name format counts nothing but is detectable", () => {
  const d = duelRecord([K("???", "!!!"), K("Inconnu", "Autre"), K("Nobody", "Desstroct")], me, foe, all);
  assert.deepEqual([d.myKills, d.foeKills, d.totalKills, d.resolvedKills], [0, 0, 3, 0]);
  assert.equal(formatDuel({ myKills: 0, foeKills: 0, totalKills: 5, resolvedKills: 5 }), "", "no fight, no label");
});

test("fed: three more kills than deaths", () => {
  const S = (k, d) => ({ scores: { kills: k, deaths: d } });
  assert.ok(isFed(S(4, 0)) && isFed(S(5, 2)));
  assert.ok(!isFed(S(4, 2)) && !isFed(S(0, 0)));
});
