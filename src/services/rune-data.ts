import streamDeck from "@elgato/streamdeck";
import { dataDragon } from "./data-dragon";
import { throttledFetch } from "./lolalytics-throttle";
import { DiskCache } from "./disk-cache";

const logger = streamDeck.logger.createScope("RuneData");

/**
 * Lolalytics JSON API — `rune` endpoint.
 *
 * Returns structured rune data at:
 *   summary.runes.pick  → most common rune page (wr, n, page{pri,sec}, set{pri[4],sec[2],mod[3]})
 *   summary.runes.win   → highest win-rate rune page (same shape)
 *
 * Tree index → Riot style ID mapping:
 *   0=Precision(8000), 1=Domination(8100), 2=Sorcery(8200), 3=Resolve(8400), 4=Inspiration(8300)
 */
const LOLALYTICS_API = "https://a1.lolalytics.com";

/**
 * Lolalytics tree index → Riot tree style ID.
 * Order: Precision, Domination, Sorcery, Resolve, Inspiration.
 */
const TREE_STYLE_IDS = [8000, 8100, 8200, 8400, 8300];

/** Keystone/rune readable names for display. */
const KEYSTONE_NAMES: Record<number, string> = {
	// Precision
	8005: "Press the Attack",
	8008: "Lethal Tempo",
	8010: "Conqueror",
	8021: "Fleet Footwork",
	// Domination
	8112: "Electrocute",
	8124: "Predator",
	8128: "Dark Harvest",
	9923: "Hail of Blades",
	// Sorcery
	8214: "Summon Aery",
	8229: "Arcane Comet",
	8230: "Stormraider's Surge", // replaced Phase Rush in 26.09
	8992: "Deathfire Touch",     // new in 26.09
	// Resolve
	8437: "Grasp of the Undying",
	8439: "Aftershock",
	8465: "Guardian",
	// Inspiration
	8351: "Glacial Augment",
	8360: "Unsealed Spellbook",
	8369: "First Strike",
};

export interface RunePageData {
	/** Riot style ID for primary tree (e.g. 8000 for Precision) */
	primaryStyleId: number;
	/** Riot style ID for secondary tree */
	subStyleId: number;
	/** 9 perk IDs: [4 primary, 2 secondary, 3 stat mods] */
	selectedPerkIds: number[];
	/** Win rate % */
	winRate: number;
	/** Number of games in sample */
	games: number;
	/** Data source label */
	source: "highest_wr" | "most_common";
	/** Human-readable keystone name */
	keystoneName: string;
	/** Share of the champion's games played with this exact page (%) */
	pickRate?: number;
	/** Win rate gain over the most common page, in points (highest_wr page only) */
	gain?: number;
	/** "real" when the gain exceeds 2 standard errors, "noise" when it does not */
	edge?: "real" | "noise";
	/** The most common and the highest-WR page are the same page */
	identical?: boolean;
}

/**
 * Fetches recommended rune pages from Lolalytics JSON API (`ep=rune` endpoint).
 *
 * Note: The SSR build page parser was removed because Lolalytics added
 * Cloudflare JS challenge protection that blocks non-browser requests.
 * The JSON API does not support matchup-specific runes (vs parameter is ignored).
 */
export class RuneData {
	private readonly CACHE_TTL = 30 * 60 * 1000; // 30 min
	private cache = new DiskCache<RunePageData[]>("rune-data.json", this.CACHE_TTL);

	constructor() {
		// Auto-invalidate cache when a new patch is detected
		dataDragon.onVersionChange((oldV, newV) => {
			logger.info(`Patch change detected (${oldV} → ${newV}), clearing rune cache`);
			this.cache.clear().catch(() => {});
		});
	}

	/**
	 * Get recommended rune pages for a champion + lane.
	 * Returns up to 2 pages: most common and highest win rate, or a single page when
	 * they are the same. The Lolalytics rune endpoint ignores the opponent (verified with
	 * vs and a second champion: identical response), so there is no matchup parameter.
	 */
	async getRecommendedRunes(championAlias: string, lane: string, tier = "emerald_plus"): Promise<RunePageData[]> {
		const patch = this.getCurrentPatch();
		const key = `${championAlias}:${lane}:${tier}:${patch}`;
		const cached = await this.cache.get(key);

		// Pages cached before pick rates existed are refetched rather than shown without them
		if (cached && cached.data.every((p) => p.pickRate !== undefined)) {
			return cached.data;
		}

		// JSON API is the only working source (SSR is blocked by Cloudflare)
		const data = await this.fetchFromApi(championAlias, lane, tier);
		if (data.length > 0) {
			await this.cache.set(key, data);
		}
		return data;
	}

	/** Extract major.minor patch from Data Dragon version (e.g. "16.11.1" → "16.11"). */
	private getCurrentPatch(): string {
		const ddVersion = dataDragon.getVersion();
		const parts = ddVersion.split(".");
		return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : ddVersion;
	}

	/** Flush cache to disk (call on shutdown). */
	async flushCache(): Promise<void> {
		await this.cache.flush();
	}

	/**
	 * Fetch rune pages from the Lolalytics JSON API (`ep=rune`).
	 */
	private async fetchFromApi(championAlias: string, lane: string, tier = "emerald_plus"): Promise<RunePageData[]> {
		const currentPatch = this.getCurrentPatch();
		// Try current patch first, then "30" (last 30 days) as fallback
		// Early in a new patch, Lolalytics may not have enough data
		const patchesToTry = [currentPatch, "30"];

		const queueParam = lane === "aram" ? "&queue=450" : "&queue=ranked";
		const apiLane = lane === "aram" ? "default" : lane;

		for (const patch of patchesToTry) {
			const url = `${LOLALYTICS_API}/mega/?ep=rune&v=1&patch=${patch}&c=${championAlias}&lane=${apiLane}&tier=${tier}${queueParam}&region=all`;

			try {
				logger.debug(`Fetching runes (patch=${patch}): ${url}`);

				const response = await throttledFetch(url, { signal: AbortSignal.timeout(10_000) });
				if (!response.ok) {
					logger.warn(`Lolalytics API returned ${response.status} for rune data (patch=${patch})`);
					continue;
				}

				const json = (await response.json()) as RuneApiResponse;

				if (!json?.summary?.runes) {
					logger.warn(`Invalid rune API response for ${championAlias} ${lane} (patch=${patch})`);
					continue;
				}

				const data = this.parseApiRunes(json.summary.runes, json.header?.n ?? 0);

				if (data.length > 0) {
					if (patch !== currentPatch) {
						logger.info(`Using patch=${patch} fallback for ${championAlias} ${lane} runes (current patch has no data)`);
					}
					logger.info(
						`Parsed ${data.length} rune page(s) for ${championAlias} ${lane}: ` +
							data.map((d) => `${d.source} ${d.keystoneName} ${d.winRate}%`).join(", "),
					);
					return data;
				}

				logger.warn(`No rune data found for ${championAlias} ${lane} (patch=${patch})`);
			} catch (e) {
				logger.error(`Rune fetch failed for ${championAlias} ${lane} (patch=${patch}): ${e}`);
			}
		}

		logger.warn(`All patch attempts failed for ${championAlias} ${lane} runes`);
		return [];
	}

	// ─────────── API response parsing ───────────

	/**
	 * Parse rune pages from the `rune` API response.
	 */
	private parseApiRunes(runes: { pick?: RuneApiEntry; win?: RuneApiEntry }, totalGames: number): RunePageData[] {
		const common = runes.pick ? this.convertApiEntry(runes.pick, "most_common") : null;
		const best = runes.win ? this.convertApiEntry(runes.win, "highest_wr") : null;

		const withRate = (p: RunePageData): RunePageData =>
			totalGames > 0 ? { ...p, pickRate: +((p.games / totalGames) * 100).toFixed(1) } : { ...p, pickRate: 0 };

		// For many champions the two are the same page: show it once instead of a toggle that does nothing.
		// Same perks is the obvious case. The less obvious one is the same SAMPLE (same games, same win
		// rate): both then describe the whole population, and the "best" set is only each row's top option
		// taken on its own, a collage whose win rate was never measured as a unit (the number it carries
		// is the common page's). Per-row gaps there are ~0.1 point, i.e. noise.
		const samePerks = !!common && !!best && common.selectedPerkIds.join() === best.selectedPerkIds.join();
		const sameSample = !!common && !!best && common.games === best.games && common.winRate === best.winRate;
		if (common && best && (samePerks || sameSample)) {
			return [{ ...withRate(common), identical: true }];
		}

		const results: RunePageData[] = [];
		if (common) results.push(withRate(common));
		if (best) {
			let page = withRate(best);
			if (common) {
				// Is the better win rate real? Compare the gain to the noise of the two samples
				const gain = best.winRate - common.winRate;
				const p1 = best.winRate / 100;
				const p2 = common.winRate / 100;
				const se = Math.sqrt((p1 * (1 - p1)) / Math.max(best.games, 1) + (p2 * (1 - p2)) / Math.max(common.games, 1)) * 100;
				page = { ...page, gain: +gain.toFixed(2), edge: gain >= 2 * se ? "real" : "noise" };
			}
			results.push(page);
		}
		return results;
	}

	/**
	 * Convert a single API rune entry into our RunePageData format.
	 */
	private convertApiEntry(entry: RuneApiEntry, source: "most_common" | "highest_wr"): RunePageData | null {
		const { set, page, wr, n } = entry;

		if (
			!set?.pri || !set?.sec || !set?.mod || !page ||
			set.pri.length !== 4 || set.sec.length !== 2 || set.mod.length !== 3
		) {
			return null;
		}

		const primaryStyleId = TREE_STYLE_IDS[page.pri] ?? this.treeFromKeystoneId(set.pri[0]);
		const subStyleId = TREE_STYLE_IDS[page.sec] ?? this.treeFromRuneId(set.sec[0]);

		if (!primaryStyleId || !subStyleId) return null;

		const selectedPerkIds = [...set.pri, ...set.sec, ...set.mod];
		const keystoneName = KEYSTONE_NAMES[set.pri[0]] ?? `Keystone ${set.pri[0]}`;

		return {
			primaryStyleId,
			subStyleId,
			selectedPerkIds,
			winRate: wr ?? 0,
			games: n ?? 0,
			source,
			keystoneName,
		};
	}

	// ─────────── Tree ID helpers ───────────

	/**
	 * Derive tree style ID from a keystone ID.
	 * Keystones: 80xx=Precision, 81xx=Domination, 82xx=Sorcery, 83xx=Inspiration, 84xx=Resolve.
	 */
	private treeFromKeystoneId(id: number): number {
		if (id >= 8000 && id < 8500) return Math.floor(id / 100) * 100;
		if (id === 9923) return 8100; // Hail of Blades (Domination)
		if (id === 8992) return 8200; // Deathfire Touch (Sorcery, 26.09)
		return 8000;
	}

	/**
	 * Derive tree style ID from a secondary rune ID.
	 */
	private treeFromRuneId(id: number): number {
		if (id >= 8400 && id < 8500) return 8400; // Resolve
		if (id >= 8300 && id < 8400) return 8300; // Inspiration
		if (id >= 8200 && id < 8300) return 8200; // Sorcery
		if (id >= 8100 && id < 8200) return 8100; // Domination
		if (id >= 8000 && id < 8100) return 8000; // Precision
		if (id >= 9100 && id < 9200) return 8000;
		return 8000;
	}
}

// ─────────── API response types ───────────

interface RuneApiEntry {
	wr: number;
	n: number;
	page: { pri: number; sec: number };
	set: { pri: number[]; sec: number[]; mod: number[] };
}

interface RuneApiResponse {
	header?: { n?: number };
	summary?: {
		runes?: {
			pick?: RuneApiEntry;
			win?: RuneApiEntry;
		};
	};
	response?: { valid?: boolean };
}

/** Singleton instance */
export const runeData = new RuneData();
