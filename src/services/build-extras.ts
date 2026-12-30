import streamDeck from "@elgato/streamdeck";
import { dataDragon } from "./data-dragon";
import { throttledFetch } from "./lolalytics-throttle";
import { DiskCache } from "./disk-cache";

const logger = streamDeck.logger.createScope("BuildExtras");

const LOLALYTICS_API = "https://a1.lolalytics.com";

export interface SkillOption {
	/** Max priority, e.g. "QEW" */
	order: string;
	/** Level by level, 1=Q 2=W 3=E 4=R (15 digits) */
	sequence: number;
	winRate: number;
	pickRate: number;
	games: number;
	source: "most_common" | "highest_wr";
}

export interface BuildExtras {
	/** The most played order, then a better one if its win rate gain is real. Empty when unusable. */
	skills: SkillOption[];
	/** Most played summoner spell pair for the lane */
	spells: [number, number] | null;
	/** Most played starting items, repeated when bought twice. Empty when unknown. */
	start: number[];
	/** Share (0-1) of each finished pair of boots among the games with one, by item id */
	boots: Record<string, number>;
}

/** The parts of the `ep=build-full` payload used here. */
export interface BuildFullResponse {
	/** [order, win rate, pick rate, games] */
	skillOrder?: [string, number, number, number][];
	/** [15-digit sequence, win rate, pick rate, games] */
	skill15?: [number, number, number, number][];
	/** ["4_12", win rate, pick rate, games] */
	spells?: [string, number, number, number][];
	/** ["1054_2003", win rate, pick rate, games] */
	startSet?: [string, number, number, number][];
	/** [item id (9999 = none), win rate, pick rate, games, average minute] */
	boots?: number[][];
}

/** "No boots", Boots and the Magical Footwear rune's: not a choice of finished boots. */
const NOT_FINISHED_BOOTS = new Set([9999, 1001, 2422]);

const SMITE = 11;
/** Under this many games nothing is concluded. */
const MIN_GAMES = 200;
/** An alternative order needs this share of games... */
const MIN_ALT_PICK_RATE = 3;
/** ...and a gain above this many standard errors (same rule as the rune pages). */
const SIGNIFICANCE_Z = 2;

/** Max priority of a level sequence: the skill that gets its 5th point first comes first. */
export function orderOf(sequence: number): string {
	const digits = String(sequence);
	const rank = (d: string): number => {
		const at = [...digits].flatMap((x, i) => (x === d ? [i] : []));
		return at.length >= 5 ? at[4] : 100 - at.length;
	};
	return ["1", "2", "3"].sort((a, b) => rank(a) - rank(b)).map((d) => " QWE"[Number(d)]).join("");
}

export function parseBuildFull(json: BuildFullResponse, lane: string): BuildExtras {
	const orders = (json.skillOrder ?? [])
		.filter(([o, , , n]) => /^(?!.*(.).*\1)[QWE]{3}$/.test(o) && n >= MIN_GAMES)
		.sort((a, b) => b[3] - a[3]);
	const sequences = [...(json.skill15 ?? [])].sort((a, b) => b[3] - a[3]);

	const option = ([order, winRate, pickRate, games]: [string, number, number, number], source: SkillOption["source"]): SkillOption | null => {
		// The win rate shown is the order's, never the sequence's: a 15-level sequence only
		// exists in games that lasted, which inflates it.
		const seq = sequences.find(([s]) => orderOf(s) === order);
		return seq ? { order, sequence: seq[0], winRate, pickRate, games, source } : null;
	};

	const skills: SkillOption[] = [];
	const common = orders[0] && option(orders[0], "most_common");
	if (common) {
		skills.push(common);
		const se = (n: number): number => 2500 / n; // variance of a ~50% win rate, in points
		const better = orders
			.slice(1)
			.filter(([, wr, pr, n]) => pr >= MIN_ALT_PICK_RATE && wr - common.winRate > SIGNIFICANCE_Z * Math.sqrt(se(n) + se(common.games)))
			.sort((a, b) => b[1] - a[1])[0];
		const alt = better && option(better, "highest_wr");
		if (alt) skills.push(alt);
	}

	const pair = (json.spells ?? [])
		.filter(([, , , n]) => n >= MIN_GAMES)
		.sort((a, b) => b[3] - a[3])
		.map(([s]) => s.split("_").map(Number))
		.find((ids) => ids.length === 2 && ids.every((n) => n > 0) && ids.includes(SMITE) === (lane === "jungle"));

	const start = [...(json.startSet ?? [])].filter((s) => s[3] >= MIN_GAMES).sort((a, b) => b[3] - a[3])[0];
	const finished = (json.boots ?? []).filter(([id]) => !NOT_FINISHED_BOOTS.has(id));
	const total = finished.reduce((s, b) => s + b[3], 0);
	return {
		skills,
		spells: pair ? [pair[0], pair[1]] : null,
		start: start ? start[0].split("_").map(Number).filter((n) => n > 0) : [],
		boots: total >= MIN_GAMES ? Object.fromEntries(finished.map((b) => [String(b[0]), b[3] / total])) : {},
	};
}

/** Skill orders, summoner spells, starting items and boots of the current patch, per champion and lane. */
class BuildExtrasService {
	private cache = new DiskCache<BuildExtras>("build-extras.json", 12 * 60 * 60 * 1000);
	private pending = new Map<string, Promise<BuildExtras | null>>();

	/** Null when the data cannot be had: callers fall back to the static tables. */
	get(alias: string, lane: string): Promise<BuildExtras | null> {
		const patch = dataDragon.getVersion().split(".").slice(0, 2).join(".");
		const key = `${alias}:${lane}:${patch}`;
		// Auto Rune and Skill Order ask for the same champion at the same moment
		let p = this.pending.get(key);
		if (!p) {
			p = this.load(key, alias, lane, patch).finally(() => this.pending.delete(key));
			this.pending.set(key, p);
		}
		return p;
	}

	private async load(key: string, alias: string, lane: string, patch: string): Promise<BuildExtras | null> {
		const cached = await this.cache.get(key);
		if (cached?.data.boots) return cached.data; // entries cached before boots existed are refetched
		// Current patch first, then the last 30 days while the new patch has too little data
		for (const p of [patch, "30"]) {
			const url = `${LOLALYTICS_API}/mega/?ep=build-full&v=1&patch=${p}&c=${alias}&lane=${lane}&tier=emerald_plus&queue=ranked&region=all`;
			try {
				const response = await throttledFetch(url, { signal: AbortSignal.timeout(10_000) });
				if (!response.ok) continue;
				const data = parseBuildFull((await response.json()) as BuildFullResponse, lane);
				if (data.skills.length === 0 && !data.spells && data.start.length === 0) continue;
				await this.cache.set(key, data);
				return data;
			} catch (e) {
				logger.warn(`Fetch failed for ${alias} ${lane} (patch=${p}): ${e}`);
			}
		}
		return null;
	}

	async flushCache(): Promise<void> {
		await this.cache.flush();
	}
}

export const buildExtras = new BuildExtrasService();
