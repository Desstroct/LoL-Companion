import streamDeck from "@elgato/streamdeck";

const logger = streamDeck.logger.createScope("Prefs");

/**
 * Plugin-wide preferences, persisted in Stream Deck's global settings.
 *
 * Per-action settings are unreliable here (Settings:{} in ProfilesV3), so
 * anything that must survive a plugin restart lives in global settings.
 * Property inspectors write to it with the `global` attribute on their
 * sdpi-* fields; the plugin keeps a synchronous cache refreshed whenever
 * they change, because polling loops cannot wait on a round trip per tick.
 *
 * `setGlobalSettings` REPLACES the whole object, so every plugin-side write
 * goes through read-merge-write, serialized on one queue, or two actions
 * saving at the same moment would erase each other's keys.
 */
export interface Prefs {
	/** Auto Accept toggle. Defaults to true when never set. */
	autoAcceptEnabled?: boolean;
	/** Role used by Smart Pick and Best Item when the client gives none ("auto" = none). */
	smartPickRole?: string;
	/** Ranking of Smart Pick: "yours" (default), "mix" or "counter". */
	smartPickMode?: string;
	/** Consecutive losses before Session Stats shows the tilt warning. */
	tiltStreak?: number;
	/** CS/min from which a laner's CS line is green / yellow. */
	csGoodLaner?: number;
	csOkLaner?: number;
	/** Same thresholds for the jungler. */
	csGoodJungle?: number;
	csOkJungle?: number;
	/** Unspent gold from which Death Timer shows the shopping prompt. */
	shopPromptGold?: number;
	/** CS gap and item-value gap (gold) that colour Lane Intel's stat line. */
	laneCsGap?: number;
	laneItemGap?: number;
	/**
	 * Weight of the two rule-of-thumb parts of a Smart Pick score (1 = default, 0 = off). The matchup or
	 * tier-list part is a measured win rate; these two are not, and cannot be validated with the data we have.
	 */
	synergyWeight?: number;
	personalWeight?: number;
	/** Best Item reorders the build when the game is going badly. */
	adaptiveItems?: boolean;
	/** Best Item follows the most played path from the items already owned. */
	conditionalItems?: boolean;
	/** Best Item suggests anti-heal / penetration against what the enemy team owns. */
	situationalItems?: boolean;
}

interface NumSpec {
	def: number;
	min: number;
	max: number;
	integer?: boolean;
}

/** Defaults and safe bounds: a value outside them is clamped, never trusted. */
const NUM_SPECS = {
	tiltStreak: { def: 3, min: 2, max: 6, integer: true },
	csGoodLaner: { def: 8, min: 4, max: 12 },
	csOkLaner: { def: 6, min: 3, max: 10 },
	csGoodJungle: { def: 7, min: 4, max: 10 },
	csOkJungle: { def: 5.5, min: 3, max: 9 },
	shopPromptGold: { def: 300, min: 100, max: 1500 },
	// The live game counts minions in steps of 10: a gap of 10 can be one minion
	laneCsGap: { def: 15, min: 3, max: 25, integer: true },
	laneItemGap: { def: 300, min: 100, max: 1500 },
	synergyWeight: { def: 1, min: 0, max: 2 },
	personalWeight: { def: 1, min: 0, max: 2 },
} as const satisfies Partial<Record<keyof Prefs, NumSpec>>;

const FLAG_DEFAULTS = {
	adaptiveItems: true,
	conditionalItems: true,
	situationalItems: true,
} as const satisfies Partial<Record<keyof Prefs, boolean>>;

export type NumericPref = keyof typeof NUM_SPECS;
export type FlagPref = keyof typeof FLAG_DEFAULTS;

let cache: Record<string, unknown> = {};
let loaded: Promise<void> | null = null;

/** Load the global settings once and keep the cache in sync with the inspectors. */
export function loadPrefs(): Promise<void> {
	loaded ??= (async () => {
		streamDeck.settings.onDidReceiveGlobalSettings((ev) => {
			cache = { ...ev.settings };
		});
		try {
			cache = { ...(await streamDeck.settings.getGlobalSettings()) };
		} catch (e) {
			logger.warn(`Could not read global settings: ${e}`);
		}
	})();
	return loaded;
}

/** Async read for startup paths that must not act on defaults by mistake. */
export async function getPref<K extends keyof Prefs>(key: K): Promise<Prefs[K] | undefined> {
	await loadPrefs();
	return cache[key] as Prefs[K] | undefined;
}

/** Synchronous numeric preference: cached, coerced, clamped, defaulted. */
export function numPref(key: NumericPref): number {
	const spec: NumSpec = NUM_SPECS[key];
	const n = Number(cache[key]);
	if (cache[key] === undefined || cache[key] === null || cache[key] === "" || !Number.isFinite(n)) return spec.def;
	const clamped = Math.min(spec.max, Math.max(spec.min, n));
	return spec.integer ? Math.round(clamped) : clamped;
}

/** Synchronous boolean preference: cached, defaulted when unset or not a boolean. */
export function flagPref(key: FlagPref): boolean {
	const v = cache[key];
	return typeof v === "boolean" ? v : FLAG_DEFAULTS[key];
}

let queue: Promise<unknown> = Promise.resolve();

export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]): Promise<void> {
	const run = async (): Promise<void> => {
		try {
			await loadPrefs();
			const all = await streamDeck.settings.getGlobalSettings();
			const next = { ...all, [key]: value };
			cache = { ...next };
			await streamDeck.settings.setGlobalSettings(next);
		} catch (e) {
			logger.warn(`Could not save pref "${String(key)}": ${e}`);
		}
	};
	const result = queue.then(run, run);
	queue = result;
	return result;
}
