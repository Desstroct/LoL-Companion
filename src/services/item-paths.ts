/**
 * Conditional item paths: recommend the next item from what the player
 * already owns, instead of one fixed 6-item build.
 *
 * Why not rank whole builds by win rate? A 6-item build only exists in long
 * games that were played to the end, so its win rate is inflated (63-77% for
 * champions near 52%) and the retained build rests on 50-400 games. Following
 * the path step by step keeps samples in the thousands up to the 3rd-4th item
 * and in the hundreds at the 5th.
 *
 * Pure logic: no Data Dragon, no I/O. Lolalytics entries are
 * [ "id_id_id" (purchase order), games, wins ].
 */

export type RawEntry = [string, number, number];

/** Trimmed `itemSet1..5` plus what is needed to place boots. */
export interface PathData {
	/** depth (1-based) -> most played entries with exactly that many items, no boots */
	steps: Record<number, RawEntry[]>;
	/** Most common 1-based position of the boots in boots-inclusive builds (0 = unknown) */
	bootsSlot: number;
	/** Boots seen in the data, most played first */
	boots: number[];
}

export interface PathStep {
	item: number;
	/** Games where this item came next on this path */
	games: number;
	/** Share of the games that continued this path (0-1) */
	share: number;
	/** Win rate of the games choosing it (0-1) */
	wr: number;
}

export type Style = "ap" | "ad" | null | undefined;

export interface PlanOptions {
	/** Item ids -> "ap" | "ad" | "generic" for a set of items (Data Dragon tags) */
	classify: (items: number[]) => "ap" | "ad" | "generic";
	style?: Style;
	/** Below this many games on a path, stop: the next step would be noise. */
	minGames?: number;
}

/** Depths available in itemSet1..5. */
export const PATH_MAX_DEPTH = 5;
const KEEP_PER_DEPTH = 100;
/** Entries with fewer games than this are not even stored. */
const KEEP_MIN_GAMES = 10;
const DEFAULT_MIN_GAMES = 150;
/** An option within this fraction of the most played one is a genuine alternative. */
const CONTENDER_RATIO = 0.6;
/** ...and needs at least this many games for its win rate to be worth comparing. */
const CONTENDER_MIN_GAMES = 100;
/** A win rate gap must exceed this many standard errors to override popularity. */
const SIGNIFICANCE_Z = 2;

const ids = (s: string): number[] => s.split("_").map(Number).filter((n) => !isNaN(n) && n > 0);

/** Keep only what the planner needs from a raw `itemSets` payload. */
export function compactPaths(
	sets: Record<string, RawEntry[] | undefined>,
	isBoots: (id: number) => boolean,
): PathData {
	const steps: Record<number, RawEntry[]> = {};
	for (let depth = 1; depth <= PATH_MAX_DEPTH; depth++) {
		steps[depth] = (sets[`itemSet${depth}`] ?? [])
			.filter(([s, g]) => g >= KEEP_MIN_GAMES && ids(s).length === depth)
			.sort((a, b) => b[1] - a[1])
			.slice(0, KEEP_PER_DEPTH);
	}

	// Where do boots usually come in? Weighted by games, only builds that have boots.
	const slot = new Map<number, number>();
	const bootsPlayed = new Map<number, number>();
	for (let depth = 2; depth <= 6; depth++) {
		for (const [s, g] of sets[`itemBootSet${depth}`] ?? []) {
			const list = ids(s);
			const at = list.findIndex(isBoots);
			if (at < 0) continue;
			slot.set(at + 1, (slot.get(at + 1) ?? 0) + g);
			bootsPlayed.set(list[at], (bootsPlayed.get(list[at]) ?? 0) + g);
		}
	}
	const best = <K>(m: Map<K, number>): K | undefined => [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
	return {
		steps,
		bootsSlot: best(slot) ?? 0,
		boots: [...bootsPlayed.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id),
	};
}

/** Every item that appears anywhere in the path data (the champion's real item pool). */
export function pathUniverse(data: PathData): Set<number> {
	const out = new Set<number>();
	for (const entries of Object.values(data.steps)) {
		for (const [s] of entries) for (const id of ids(s)) out.add(id);
	}
	return out;
}

interface Candidate {
	item: number;
	games: number;
	wins: number;
}

/**
 * Entries one step deeper whose first `k` items are the items already
 * owned, in any order (the feed records purchase order, players do not
 * always follow it), grouped by the item that came next.
 * `tolerance` 1 also accepts paths that share all but one owned item.
 */
function candidatesFor(data: PathData, owned: Set<number>, tolerance: 0 | 1): Candidate[] {
	const k = owned.size;
	const grouped = new Map<number, Candidate>();
	for (const [s, g, w] of data.steps[k + 1] ?? []) {
		const list = ids(s);
		const prefix = list.slice(0, k);
		const next = list[k];
		if (next === undefined || owned.has(next)) continue;
		const overlap = prefix.filter((id) => owned.has(id)).length;
		if (overlap < k - tolerance) continue;
		const c = grouped.get(next) ?? { item: next, games: 0, wins: 0 };
		c.games += g;
		c.wins += w;
		grouped.set(next, c);
	}
	return [...grouped.values()];
}

/**
 * Plan the next items from what is owned, greedily: at each step take the
 * most played continuation (a win rate only breaks ties between options that
 * are nearly as popular), then continue from there. Stops when the data runs
 * thin or the depth limit is reached; the caller completes the build.
 *
 * `owned` must be completed, non-boots items of the champion's item pool.
 */
export function planPath(
	data: PathData,
	owned: number[],
	maxNew: number,
	opts: PlanOptions,
): PathStep[] {
	const minGames = opts.minGames ?? DEFAULT_MIN_GAMES;
	const current = new Set(owned);
	const out: PathStep[] = [];

	while (out.length < maxNew && current.size < PATH_MAX_DEPTH) {
		// Exact match first; one deviation is tolerated on the first step only, and only once
		// at least 2 items are owned: with a single item "all but one" would ignore it entirely
		// and propose the continuation of some other path.
		let cands = candidatesFor(data, current, 0);
		if (out.length === 0 && current.size >= 2 && cands.reduce((s, c) => s + c.games, 0) < minGames) {
			cands = candidatesFor(data, current, 1);
		}
		const total = cands.reduce((s, c) => s + c.games, 0);
		if (total < minGames) break;

		// Keep the champion's damage type when it is known
		let pool = cands;
		if (opts.style) {
			const fit = cands.filter((c) => {
				const kind = opts.classify([...current, c.item]);
				return kind === opts.style || kind === "generic";
			});
			if (fit.length > 0) pool = fit;
			// Items of no style (tank ones) fit any: AP Malphite was given Sunfire with Sorcerer's Shoes.
			// They wait when the style itself is really played from here.
			const exact = fit.filter((c) => opts.classify([...current, c.item]) === opts.style);
			const games = exact.reduce((s, c) => s + c.games, 0);
			if (games >= minGames && games >= total * MIN_EXACT_SHARE) pool = exact;
		}

		// The most played option wins by default. A less played one only replaces it when its win rate is
		// better by more than the noise (2 standard errors of the difference): otherwise a 0.2 point gap
		// would decide the build.
		const top = [...pool].sort((a, b) => b.games - a.games)[0];
		const topWr = top.wins / top.games;
		const better = pool
			.filter((c) => c !== top && c.games >= top.games * CONTENDER_RATIO && c.games >= CONTENDER_MIN_GAMES)
			.filter((c) => {
				const wr = c.wins / c.games;
				const se = Math.sqrt((topWr * (1 - topWr)) / top.games + (wr * (1 - wr)) / c.games);
				return wr - topWr >= SIGNIFICANCE_Z * se;
			})
			.sort((a, b) => b.wins / b.games - a.wins / a.games);
		const chosen = better[0] ?? top;

		out.push({ item: chosen.item, games: chosen.games, share: chosen.games / total, wr: chosen.wins / chosen.games });
		current.add(chosen.item);
	}
	return out;
}

/** Under this share of the players with the same items, a purchase is not brought forward. */
const MIN_FORWARD_SHARE = 0.1;

/**
 * May `item` be bought next, out of the planned order? Only after a first finished item, and only if enough
 * players do it from the same items. One fed enemy put Zhonya's before Rylai's on a support Swain (1% of the
 * games, 35% once Rylai's is there), and a losing Jinx was sent to Guardian Angel first.
 * `owned`: finished items of the champion's pool, without boots.
 */
export function canComeForward(data: PathData | undefined, owned: number[], item: number): boolean {
	if (!data || owned.length === 0) return false;
	const cands = candidatesFor(data, new Set(owned), 0);
	const total = cands.reduce((s, c) => s + c.games, 0);
	return total > 0 && (cands.find((c) => c.item === item)?.games ?? 0) / total >= MIN_FORWARD_SHARE;
}

/** Share of the games from which the items of the style itself are preferred to neutral ones. */
const MIN_EXACT_SHARE = 0.2;

const universeCache = new WeakMap<PathData, Set<number>>();

/** Same as pathUniverse, computed once per data object (Best Item asks every poll). */
export function cachedUniverse(data: PathData): Set<number> {
	let u = universeCache.get(data);
	if (!u) {
		u = pathUniverse(data);
		universeCache.set(data, u);
	}
	return u;
}

/**
 * Turn a plan into a build of `size` items so the existing display (next
 * item, browse, progress) keeps working unchanged:
 *   owned items, then the planned steps, boots slotted at their usual
 *   position, then whatever the fixed build still has to fill the rest.
 *
 * `boots` is the boots item to recommend (null = none). Items are never
 * duplicated.
 */
export function mergePlan(
	fixedBuild: number[],
	owned: number[],
	steps: PathStep[],
	boots: number | null,
	bootsSlot: number,
	isBoots: (id: number) => boolean,
	size = 6,
): number[] {
	const ordered: number[] = [];
	for (const id of [...owned, ...steps.map((s) => s.item)]) if (!ordered.includes(id)) ordered.push(id);

	if (boots !== null && !ordered.includes(boots)) {
		const at = Math.min(Math.max(bootsSlot - 1, 0), ordered.length);
		ordered.splice(at, 0, boots);
	}
	for (const id of fixedBuild) {
		if (ordered.length >= size) break;
		if (ordered.includes(id) || (isBoots(id) && boots !== null)) continue;
		ordered.push(id);
	}
	return ordered.slice(0, size);
}

/** The items of the longest builds known, most played first: what is bought last, unlike `itemPopularity`. */
export function lateItems(data: PathData): number[] {
	const games = new Map<number, number>();
	for (const [s, g] of data.steps[PATH_MAX_DEPTH] ?? []) for (const id of ids(s)) games.set(id, (games.get(id) ?? 0) + g);
	return [...games].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

const popularityCache = new WeakMap<PathData, Map<number, number>>();

/** Games in which each item of the pool appears, across every path entry (a ranking, not a win rate). */
export function itemPopularity(data: PathData): Map<number, number> {
	let m = popularityCache.get(data);
	if (!m) {
		m = new Map();
		for (const entries of Object.values(data.steps)) {
			for (const [s, g] of entries) for (const id of ids(s)) m.set(id, (m.get(id) ?? 0) + g);
		}
		popularityCache.set(data, m);
	}
	return m;
}
