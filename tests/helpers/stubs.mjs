/**
 * Module sources that replace the plugin's dependencies in tests (see load.mjs).
 * They talk to the test through `globalThis` so each test controls its own scenario.
 */
import { fixture } from "./load.mjs";

/** @elgato/streamdeck: a logger that records, and global settings backed by `globalThis.__sd`. */
export const STREAMDECK = `
const sd = globalThis.__sd ?? (globalThis.__sd = { store: {}, writes: [], listener: null, logs: [] });
const scope = (name) => ({
  info: (m) => sd.logs.push(["info", name, String(m)]),
  warn: (m) => sd.logs.push(["warn", name, String(m)]),
  error: (m) => sd.logs.push(["error", name, String(m)]),
  debug: () => {},
});
const streamDeck = {
  logger: { createScope: scope },
  settings: {
    getGlobalSettings: async () => ({ ...globalThis.__sd.store }),
    setGlobalSettings: async (v) => { globalThis.__sd.store = { ...v }; globalThis.__sd.writes.push({ ...v }); },
    onDidReceiveGlobalSettings: (l) => { globalThis.__sd.listener = l; },
  },
};
export default streamDeck;
`;

/** In-memory DiskCache with the same surface. */
export const DISK_CACHE = `
export class DiskCache {
  constructor() { this.m = new Map(); }
  async get(k) { return this.m.get(k); }
  async set(k, d, ts) { this.m.set(k, { data: d, timestamp: ts ?? Date.now() }); }
  async getRaw(k) { return this.m.get(k); }
  async flush() {}
  async clear() { this.m.clear(); }
  async markStale(p = "") { this.old = new Map(this.m); for (const k of [...this.m.keys()]) if (k.startsWith(p)) this.m.delete(k); }
  async fallback(k) { return (this.m.get(k) ?? this.old?.get(k))?.data ?? null; }
}
`;

/** throttledFetch answered by the test: globalThis.__fetch(url) returns a JSON payload (or throws). */
export const THROTTLED_FETCH = `
export const throttledFetch = async (url) => {
  globalThis.__fetchCalls = (globalThis.__fetchCalls ?? []).concat(url);
  const data = await globalThis.__fetch(url);
  return { ok: data !== null && data !== undefined, status: data == null ? 404 : 200, json: async () => data };
};
`;

/** Data Dragon built from the recorded fixtures (the subset of the API the code under test uses). */
export function dataDragonStub() {
  const champs = fixture("champions.json");
  const { version, items } = fixture("items.json");
  const norm = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/['\s.]/g, "");
  return `
const champs = ${JSON.stringify(champs.champions)};
const items = ${JSON.stringify(items)};
const norm = ${norm.toString()};
const tier2 = new Set(Object.entries(items).filter(([id, it]) => it.tags.includes("Boots") && it.gold.purchasable && it.gold.total > 500 && it.gold.total <= 1500).map(([id]) => Number(id)));
export const dataDragon = {
  getVersion: () => ${JSON.stringify(champs.version ?? version)},
  onVersionChange() {},
  isReady: () => true,
  getChampionByKey: (k) => champs.find((c) => c.key === String(k)),
  getChampionByName: (n) => champs.find((c) => norm(c.name) === norm(n) || norm(c.id) === norm(n)),
  getChampion: (id) => champs.find((c) => c.id === id),
  getItem: (id) => items[String(id)],
  getItemName: (id) => items[String(id)]?.name ?? "?" + id,
  getItemCost: (id) => items[String(id)]?.gold.total ?? 0,
  isBootsItem: (id) => { const i = items[String(id)]; return !!i && i.tags.includes("Boots") && i.gold.purchasable && id < 200000; },
  isTier2Boots: (id) => tier2.has(Number(id)),
  getTier2BootsIds: () => tier2,
};
`;
}

/** Look an item or champion up by name in the fixtures (tests read nicer with names than ids). */
export function itemId(name) {
  const { items } = fixture("items.json");
  const hit = Object.entries(items).find(([, it]) => it.name === name);
  if (!hit) throw new Error(`No item "${name}" in the fixtures`);
  return Number(hit[0]);
}
export function champKey(name) {
  const hit = fixture("champions.json").champions.find((c) => c.name === name);
  if (!hit) throw new Error(`No champion "${name}" in the fixtures`);
  return hit.key;
}
