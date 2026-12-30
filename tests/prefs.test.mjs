import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { STREAMDECK } from "./helpers/stubs.mjs";

// prefs keeps module state (its cache), so every test gets a fresh module and a fresh store
async function fresh(store = {}) {
  globalThis.__sd = { store: { ...store }, writes: [], listener: null, logs: [] };
  return loadTs("src/services/prefs.ts", { "@elgato/streamdeck": STREAMDECK });
}

test("unset preferences give their defaults", async () => {
  const p = await fresh();
  await p.loadPrefs();
  assert.equal(p.numPref("tiltStreak"), 3);
  assert.equal(p.numPref("csOkJungle"), 5.5);
  assert.equal(p.numPref("synergyWeight"), 1);
  assert.equal(p.flagPref("adaptiveItems"), true);
  assert.equal(p.flagPref("situationalItems"), true);
});

test("values from the inspectors are coerced, clamped and defaulted, never trusted", async () => {
  const p = await fresh();
  await p.loadPrefs();
  globalThis.__sd.listener({ settings: { tiltStreak: 4, csGoodLaner: "9.5", shopPromptGold: 99999, laneCsGap: "abc", csOkLaner: null, laneItemGap: "", adaptiveItems: false } });
  assert.equal(p.numPref("tiltStreak"), 4);
  assert.equal(p.numPref("csGoodLaner"), 9.5, "a numeric string is coerced");
  assert.equal(p.numPref("shopPromptGold"), 1500, "above the bound: clamped");
  assert.equal(p.numPref("laneCsGap"), 15, "text: default");
  assert.equal(p.numPref("csOkLaner"), 6, "null: default");
  assert.equal(p.numPref("laneItemGap"), 300, "empty: default");
  assert.equal(p.flagPref("adaptiveItems"), false, "an explicit false is respected");

  globalThis.__sd.listener({ settings: { tiltStreak: 1, laneCsGap: 7.6, csGoodJungle: -5, adaptiveItems: "yes" } });
  assert.equal(p.numPref("tiltStreak"), 2, "below the bound: clamped up");
  assert.equal(p.numPref("laneCsGap"), 8, "integers are rounded");
  assert.equal(p.numPref("csGoodJungle"), 4);
  assert.equal(p.flagPref("adaptiveItems"), true, "a non-boolean falls back to the default");
});

test("setPref merges instead of replacing, and updates the cache at once", async () => {
  const p = await fresh({ smartPickRole: "top", tiltStreak: 5 });
  await p.setPref("autoAcceptEnabled", false);
  assert.deepEqual(globalThis.__sd.writes.at(-1), { smartPickRole: "top", tiltStreak: 5, autoAcceptEnabled: false });
  assert.equal(p.numPref("tiltStreak"), 5);
});

test("concurrent writes from two actions do not erase each other", async () => {
  const p = await fresh();
  await Promise.all([p.setPref("smartPickRole", "mid"), p.setPref("autoAcceptEnabled", true), p.setPref("tiltStreak", 4)]);
  assert.deepEqual(globalThis.__sd.store, { smartPickRole: "mid", autoAcceptEnabled: true, tiltStreak: 4 });
});

test("getPref waits for the first load", async () => {
  const p = await fresh({ autoAcceptEnabled: false });
  assert.equal(await p.getPref("autoAcceptEnabled"), false);
});
