import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";
import { STREAMDECK } from "./helpers/stubs.mjs";

globalThis.__sd = { store: {}, writes: [], listener: null, logs: [] };
const { HoldDetector } = await loadTs("src/services/hold.ts", { "@elgato/streamdeck": STREAMDECK });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("a release before the threshold is a short press and the long action never fires", async () => {
  const longs = [];
  const h = new HoldDetector((id) => longs.push(id), 60);
  h.down("A");
  await sleep(15);
  assert.equal(h.up("A"), true);
  await sleep(90);
  assert.deepEqual(longs, []);
});

test("the long action fires while the control is still held, once, and the release is not a tap", async () => {
  const longs = [];
  const h = new HoldDetector((id) => longs.push(id), 60);
  h.down("A");
  await sleep(120);
  assert.deepEqual(longs, ["A"], "fired before release");
  assert.equal(h.up("A"), false);
  assert.deepEqual(longs, ["A"], "only once");
});

test("controls are independent", async () => {
  const longs = [];
  const h = new HoldDetector((id) => longs.push(id), 60);
  h.down("A"); h.down("B");
  await sleep(15);
  const a = h.up("A");
  await sleep(90);
  const b = h.up("B");
  assert.deepEqual([a, b, longs], [true, false, ["B"]]);
});

test("a release with no matching press is ignored", () => {
  assert.equal(new HoldDetector(() => {}, 60).up("nobody"), false);
});

test("pressing again restarts the timing", async () => {
  const longs = [];
  const h = new HoldDetector((id) => longs.push(id), 60);
  h.down("A"); await sleep(40); h.down("A"); await sleep(40);
  assert.deepEqual(longs, [], "80ms after the first press but only 40 after the second");
  await sleep(60);
  assert.deepEqual(longs, ["A"]);
  h.up("A");
});

test("cancel drops a pending press (the action left the page)", async () => {
  const longs = [];
  const h = new HoldDetector((id) => longs.push(id), 60);
  h.down("C"); h.cancel("C");
  await sleep(90);
  assert.deepEqual(longs, []);
  assert.equal(h.up("C"), false);
});

test("a failing long handler, sync or async, is logged and never thrown", async () => {
  const before = globalThis.__sd.logs.filter(([lvl]) => lvl === "error").length;
  const sync = new HoldDetector(() => { throw new Error("boom"); }, 30);
  const asyncH = new HoldDetector(async () => { throw new Error("async boom"); }, 30);
  sync.down("X"); asyncH.down("Y");
  await sleep(80);
  const errors = globalThis.__sd.logs.filter(([lvl]) => lvl === "error").slice(before);
  assert.equal(errors.length, 2);
  assert.ok(errors.some(([, , m]) => m.includes("boom")) && errors.some(([, , m]) => m.includes("async boom")));
});
