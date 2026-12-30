import streamDeck from "@elgato/streamdeck";
import { throttledFetch } from "./lolalytics-throttle";

const logger = streamDeck.logger.createScope("Lolalytics");

const API = "https://a1.lolalytics.com/mega/";

/** Under this many games of the champion in the lane, its statistics are not trusted as they are. */
export const MIN_TRUSTED_GAMES = 1000;

/** Statistics barely move within a day once a patch has enough games. */
export const STATS_TTL = 12 * 60 * 60 * 1000;
/** Data that had to come from the last 30 days: the new patch may soon have enough games. */
const WIDE_TTL = 2 * 60 * 60 * 1000;

export interface Loaded<T> {
	data: T;
	games: number;
}

export interface Best<T> extends Loaded<T> {
	/** "patch" = current patch, "30d" = last 30 days, because the patch has too few games */
	from: "patch" | "30d";
	/** Cache timestamp to use with STATS_TTL */
	timestamp: number;
}

/** What the last download of each kind of data gave, for the Data Status key. */
const outcomes = new Map<string, "patch" | "30d" | "failed">();
export const outcomeOf = (id: string): "patch" | "30d" | "failed" | undefined => outcomes.get(id);

/**
 * One kind of statistics, from the current patch if it has enough games, else from the last 30 days.
 * In the first days of a patch the new data exists but rests on a few hundred games: it used to be
 * taken as soon as it was not empty. When both are thin the larger sample wins.
 *
 * @param query parameters other than the common ones, e.g. "ep=rune&c=ahri&lane=middle"
 * @param parse null when the answer holds nothing usable
 */
export async function loadBest<J, T>(id: string, patch: string, query: string, parse: (json: J) => Loaded<T> | null, tier = "emerald_plus"): Promise<Best<T> | null> {
	let down = false;
	const load = async (p: string): Promise<Loaded<T> | null> => {
		const url = `${API}?${query}&v=1&patch=${p}&tier=${tier}&queue=ranked&region=all`;
		for (let attempt = 1; ; attempt++) {
			try {
				const response = await throttledFetch(url, { signal: AbortSignal.timeout(10_000) });
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				return parse((await response.json()) as J);
			} catch (e) {
				logger.warn(`${id} (patch=${p}, attempt ${attempt}): ${e}`);
				if (attempt === 2) {
					down = true;
					return null;
				}
				await new Promise((r) => setTimeout(r, 1000));
			}
		}
	};

	const current = await load(patch);
	if (current && current.games >= MIN_TRUSTED_GAMES) {
		outcomes.set(id, "patch");
		return { ...current, from: "patch", timestamp: Date.now() };
	}
	// A site that does not answer will not answer for the other period either: a draft cannot wait
	const wide = down ? null : await load("30");
	const best = wide && (!current || wide.games > current.games) ? wide : current;
	if (!best) {
		outcomes.set(id, "failed");
		return null;
	}
	const from = best === wide ? "30d" : "patch";
	outcomes.set(id, from);
	if (from === "30d") logger.info(`${id}: last 30 days used (${wide?.games} games, ${current?.games ?? 0} on ${patch})`);
	return { ...best, from, timestamp: Date.now() - STATS_TTL + WIDE_TTL };
}

/** Data Dragon id to Lolalytics name. Wukong is the only one of the 173 that differs: he had no data at all. */
export function lolalyticsAlias(ddId: string): string {
	return ddId === "MonkeyKing" ? "wukong" : ddId.toLowerCase().replace(/['\s.]/g, "");
}
