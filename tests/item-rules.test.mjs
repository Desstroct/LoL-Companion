import test from "node:test";
import assert from "node:assert/strict";
import { loadTs, fixture } from "./helpers/load.mjs";
import { itemId } from "./helpers/stubs.mjs";

const { exclusive, withoutExclusive, withoutUnadvised, boughtAs, wrongStyle } = await loadTs("src/services/item-rules.ts");
const { suggest, placeItem } = await loadTs("src/services/situational.ts");
const { planPath } = await loadTs("src/services/item-paths.ts");
const { lolalyticsAlias } = await loadTs("src/services/lolalytics.ts", {
  "lolalytics-throttle": "export const throttledFetch = async () => { throw new Error('offline'); };",
  "@elgato/streamdeck": "export default { logger: { createScope: () => ({ info() {}, warn() {}, error() {}, debug() {} }) } };",
});

const items = fixture("items.json").items;
const L = { tagsOf: (id) => items[id]?.tags ?? [], descriptionOf: (id) => items[id]?.description ?? "", costOf: (id) => items[id]?.gold.total ?? 0 };
const [LDR, MORTAL, IE, ZHONYA, GA, DD, YOUMUU, COLLECTOR] = ["Lord Dominik's Regards", "Mortal Reminder", "Infinity Edge", "Zhonya's Hourglass", "Guardian Angel", "Death's Dance", "Youmuu's Ghostblade", "The Collector"].map(itemId);
const none = () => false;

test("the shop sells one item of each group", () => {
  assert.ok(exclusive(LDR, MORTAL) && exclusive(MORTAL, LDR));
  assert.ok(!exclusive(LDR, LDR) && !exclusive(LDR, IE));
  assert.deepEqual(withoutExclusive([IE, LDR, MORTAL], [], none), [IE, LDR]);
  assert.deepEqual(withoutExclusive([IE, LDR], [MORTAL], (id) => id === MORTAL), [IE], "an owned item outside the build counts");
  assert.deepEqual(withoutExclusive([LDR, MORTAL], [MORTAL], (id) => id === MORTAL), [MORTAL], "the owned one stays");
  assert.deepEqual(withoutExclusive([IE, LDR, MORTAL], [], none, [IE, MORTAL, GA, DD]), [IE, LDR, GA], "the slot is filled again");
});

test("quest items of supports and Mejai's are never advised, their games are kept", () => {
  const sets = withoutUnadvised({ itemSet1: [["3877", 900, 500]], itemSet2: [["3877_3071", 100, 60], ["3071_3041", 10, 9], ["3071_3142", 40, 20]], itemBootSet2: [["3006_3877", 7, 3]], other: 5 });
  assert.deepEqual(sets.itemSet1, [["3071", 110, 69]]);
  assert.deepEqual(sets.itemSet2, [["3071_3142", 40, 20]]);
  assert.deepEqual(sets.itemBootSet1, [["3006", 7, 3]]);
  assert.equal(sets.other, 5);
});

test("a charged item is the one that was bought", () => {
  assert.deepEqual([3042, 3040, 3121, 3031].map(boughtAs), [3004, 3003, 3119, 3031]);
});

test("Wukong is the one champion Lolalytics names differently", () => {
  assert.deepEqual(["MonkeyKing", "KSante", "MasterYi"].map(lolalyticsAlias), ["wukong", "ksante", "masteryi"]);
});

test("situational items follow the build style (Zhonya's on AD Shaco, Mortal Reminder on AP Shaco)", () => {
  const pool = new Map([[ZHONYA, 900], [MORTAL, 800], [GA, 300], [YOUMUU, 1000]]);
  const ask = (need, style, owned) => suggest([{ need, who: ["X"] }], pool, owned, style, L)?.item ?? null;
  assert.equal(ask("armor", "ad", [YOUMUU, COLLECTOR]), GA);
  assert.equal(ask("armor", "ap", []), ZHONYA);
  assert.equal(ask("antiheal", "ap", []), null);
  assert.equal(ask("antiheal", "ad", []), MORTAL);
  assert.equal(ask("antiheal", "ad", [LDR]), null, "Lord Dominik's owned: the shop refuses Mortal Reminder");
  assert.ok(!wrongStyle(L.tagsOf(itemId("Thornmail")), "ad"), "defensive items suit both");
});

test("an AD build gets its damage before a defensive item", () => {
  const ask = (owned) => suggest([{ need: "armor", who: ["X"] }], new Map([[GA, 300]]), owned, "ad", L)?.item ?? null;
  assert.equal(ask([YOUMUU, itemId("Doran's Blade")]), null);
  assert.equal(ask([YOUMUU, COLLECTOR]), GA);
});

test("the situational item takes the place of the one it excludes", () => {
  assert.deepEqual(placeItem([IE, LDR, GA], MORTAL, none, none), [IE, MORTAL, GA]);
  assert.deepEqual(placeItem([IE, GA, DD], MORTAL, none, none), [IE, GA, MORTAL]);
});

test("AP Malphite starts with an AP item, not with the tank item that suits any style", () => {
  const AP = 1, TANK = 2;
  const first = (ap) => planPath({ steps: { 1: [["2", 5000, 2600], ["1", ap, ap / 2]], 2: [], 3: [], 4: [], 5: [] }, bootsSlot: 0, boots: [] }, [], 1, {
    classify: (ids) => (ids.includes(AP) ? "ap" : "generic"), style: "ap",
  })[0].item;
  assert.equal(first(2500), AP);
  assert.equal(first(500), TANK, "9% of the games do not make a style");
});

test("boots upgraded by the mid quest are boots, whatever Riot's tags say", async () => {
  const { tagUpgradedBoots } = await loadTs("src/services/item-rules.ts");
  const it = { 1001: { tags: ["Boots"] }, 1042: { tags: ["AttackSpeed"] }, 3006: { tags: ["Boots"], from: ["1001", "1042"] }, 3172: { tags: ["AttackSpeed"], from: ["3006"] }, 3170: { tags: ["Boots"], from: ["3006"] }, 6: { tags: ["Damage"], from: ["1042"] } };
  tagUpgradedBoots(it);
  assert.deepEqual(it[3172].tags, ["AttackSpeed", "Boots"]);
  assert.deepEqual(it[3170].tags, ["Boots"], "not twice");
  assert.deepEqual(it[6].tags, ["Damage"]);
});
