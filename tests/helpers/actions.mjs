/**
 * Drives whole actions on simulated drafts: a fake League client (`client`), fake keys and dials that remember
 * what they show, and answers that arrive when the test says so (`deferred`).
 */
import { STREAMDECK, champKey } from "./stubs.mjs";

globalThis.__sd = { store: {}, writes: [], listener: null, logs: [] };
export const client = globalThis.__client = {};
export const logs = (scope, level = "info") => globalThis.__sd.logs.filter(([l, s]) => l === level && s === scope).map(([, , m]) => m);

export const SDK = `${STREAMDECK}
export const action = () => (c) => c;
export class SingletonAction { get actions() { return globalThis.__actions; } }`;

/** The League client as the actions see it. */
export const CLIENT_STUBS = {
  "@elgato/streamdeck": SDK,
  "lcu-connector": "export const lcuConnector = { isConnected: () => globalThis.__client.connected };",
  "lcu-api": `export const lcuApi = {
  getGameflowPhase: async () => globalThis.__client.phase,
  getChampSelectSession: async () => globalThis.__client.session,
  getRunePages: async () => [{ id: 1, name: "LoL Companion", isEditable: true, isDeletable: true }],
  updateRunePage: async (id, page) => { globalThis.__client.applied.push(page.selectedPerkIds[0]); return true; },
  setSummonerSpells: async (a, b) => { globalThis.__client.spells.push([a, b]); return !globalThis.__client.noSpells; },
};`,
  "game-mode": "export const gameMode = { isARAM: () => globalThis.__client.mode === 'ARAM', isArena: () => globalThis.__client.mode === 'CHERRY' };",
  "lol-icons": `export const getChampionIcon = async (a) => "icon:" + a; export const prefetchChampionIcons = () => {};
export const getRuneIcon = async () => null; export const getSpellIconById = async () => null;`,
};

/** Share of games per lane, as championStats.getLaneShares() gives it. */
export const SHARES = new Map([
  [champKey("Jinx"), { bottom: 0.99, middle: 0.01 }],
  [champKey("Ahri"), { middle: 0.96, support: 0.04 }],
  [champKey("Lux"), { support: 0.55, middle: 0.37, bottom: 0.08 }],
]);

export function reset() {
  Object.assign(client, { connected: true, phase: "ChampSelect", mode: "CLASSIC", session: draft(), applied: [], spells: [], noSpells: false });
  globalThis.__sd.store = {};
  globalThis.__sd.logs.length = 0;
  globalThis.__sd.listener?.({ settings: {} });
}

/** Save global settings the way an inspector does. */
export function setGlobal(settings) {
  globalThis.__sd.store = { ...globalThis.__sd.store, ...settings };
  globalThis.__sd.listener?.({ settings: globalThis.__sd.store });
}

/** A draft seen by the local player: the position given by the client, the hovered or locked champion. */
export function draft({ position = "", champion = "", intent = "", locked = false, ban = false, enemies = [], allies = [] } = {}) {
  const id = (name) => (name ? Number(champKey(name)) : 0);
  const mate = (cellId) => ([name, assignedPosition = ""]) => ({ cellId, championId: id(name), championPickIntent: 0, assignedPosition });
  return {
    localPlayerCellId: 0,
    myTeam: [{ cellId: 0, championId: id(champion), championPickIntent: id(intent), assignedPosition: position }, ...allies.map((a, i) => mate(i + 1)(a))],
    theirTeam: enemies.map((e, i) => mate(i + 5)(e)),
    actions: [
      [{ actorCellId: 3, type: "ban", isInProgress: ban, completed: !ban, championId: 0 }],
      [{ actorCellId: 0, type: "pick", isInProgress: !locked, completed: locked, championId: id(champion) }],
      ...enemies.map(([name], i) => [{ actorCellId: i + 5, type: "pick", completed: true, championId: id(name) }]),
    ],
  };
}

const text = (v) => (v && typeof v === "object" ? v.value : v);

/** A key or a dial that keeps what it shows. */
/** The texts of a drawn key, one per line (the corner badge comes first). */
export function wordsOf(image) {
  if (!String(image).startsWith("data:image/svg+xml;base64,")) return "";
  const svg = Buffer.from(image.split(",")[1], "base64").toString();
  const plain = (t) => t.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  return [...svg.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)].map((m) => plain(m[1])).join("\n");
}
/** The pictures of a drawn key. */
export const picturesOf = (image) => [...Buffer.from(String(image).split(",")[1] ?? "", "base64").toString().matchAll(/<image href="([^"]*)"/g)].map((m) => m[1]);

export function surface(kind, id, settings = {}) {
  const shown = { title: "", image: "" };
  // What a key says, written as a title or drawn
  Object.defineProperty(shown, "text", { get: () => [shown.title, wordsOf(shown.image)].filter(Boolean).join("\n") });
  return {
    id, shown, settings,
    isKey: () => kind === "key", isDial: () => kind === "dial",
    getSettings: async () => settings,
    setTitle: async (t) => { shown.title = t; },
    setImage: async (i) => { shown.image = i; },
    setFeedback: async (f) => { for (const [k, v] of Object.entries(f)) shown[k] = text(v); },
    setFeedbackLayout: async () => {}, showOk: async () => {}, showAlert: async () => { shown.alert = true; },
    /** Everything written on it, in one string */
    all: () => Object.entries(shown).filter(([k]) => k !== "image").map(([, v]) => v).concat(shown.text).join(" | "),
  };
}

export function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
/** Let everything that can run without a pending answer run. */
export const settle = () => new Promise((r) => setTimeout(r, 15));
