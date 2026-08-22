import streamDeck from "@elgato/streamdeck";
import { dataDragon } from "./data-dragon";
import { throttledFetch } from "./lolalytics-throttle";
import { DiskCache } from "./disk-cache";

const logger = streamDeck.logger.createScope("ItemBuilds");

/**
 * Lolalytics JSON API — `build-itemset` endpoint.
 *
 * Returns structured item set data:
 *   itemSet1..5:     arrays of [itemIds, games, wins] without boots
 *   itemBootSet1..6: arrays of [itemIds, games, wins] with boots included
 *
 * Item IDs within an entry are underscore-separated (e.g. "3161_3047_6699").
 * Entries are NOT pre-sorted — we sort by games played (index 1) or win rate.
 */
const LOLALYTICS_API = "https://a1.lolalytics.com";

export interface ItemBuild {
	/** Starting items (e.g., Doran's Blade + Health Potion) */
	startingItems: number[];
	/** Full 6-item build in purchase order (boots + 5 items) */
	fullBuild: number[];
}

/**
 * Fetches and caches recommended item builds from Lolalytics.
 */
export class ItemBuilds {
	/** Cache: "championAlias:lane" → { data, timestamp } */
	private readonly CACHE_TTL = 30 * 60 * 1000; // 30 minutes
	private cache = new DiskCache<ItemBuild>("item-builds.json", this.CACHE_TTL);

	constructor() {
		// Auto-invalidate cache when a new patch is detected
		dataDragon.onVersionChange((oldV, newV) => {
			logger.info(`Patch change detected (${oldV} → ${newV}), clearing item build cache`);
			this.cache.clear().catch(() => {});
		});
	}

	/**
	 * Get the recommended item build for a champion on a lane.
	 *
	 * @param championAlias Lolalytics alias (e.g., "aatrox", "masteryi")
	 * @param lane Lolalytics lane (e.g., "top", "jungle", "middle", "bottom", "support")
	 * @param style When provided, picks the most-played build of that damage type instead of overall most-played
	 * @param tier Lolalytics tier param (e.g. "emerald_plus", "gold_plus") — defaults to emerald_plus
	 */
	async getBuild(championAlias: string, lane: string, style?: "ap" | "ad", tier = "emerald_plus"): Promise<ItemBuild | null> {
		const patch = this.getCurrentPatch();
		const key = style ? `${championAlias}:${lane}:${style}:${tier}:${patch}` : `${championAlias}:${lane}:${tier}:${patch}`;
		const cached = await this.cache.get(key);

		if (cached) {
			return cached.data;
		}

		// Try current patch first, then "30" (last 30 days) as fallback
		// Early in a new patch, Lolalytics may not have enough data
		const patchesToTry = [patch, "30"];

		// ARAM uses queue=450 instead of ranked
		const queueParam = lane === "aram" ? "&queue=450" : "&queue=ranked";
		const apiLane = lane === "aram" ? "default" : lane;

		for (const p of patchesToTry) {
			const url = `${LOLALYTICS_API}/mega/?ep=build-itemset&v=1&patch=${p}&c=${championAlias}&lane=${apiLane}&tier=${tier}${queueParam}&region=all`;

			const maxRetries = 1;

			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				try {
					if (attempt > 0) {
						await new Promise((r) => setTimeout(r, 1000));
					}

					logger.debug(`Fetching build (patch=${p}, attempt ${attempt + 1}): ${url}`);

					const response = await throttledFetch(url, { signal: AbortSignal.timeout(10_000) });
					if (!response.ok) {
						logger.warn(`Lolalytics API returned ${response.status} for ${championAlias} ${lane} build (patch=${p})`);
						continue;
					}

					const json = (await response.json()) as {
						itemSets?: Record<string, [string, number, number][]>;
						response?: { valid?: boolean };
					};

					if (!json?.itemSets) {
						logger.warn(`Invalid API response for ${championAlias} ${lane} build (patch=${p})`);
						continue;
					}

					const build = this.extractBuild(json.itemSets, style, lane);

					if (!build || build.fullBuild.length === 0) {
						logger.warn(`Parsed no build data for ${championAlias} ${lane} (patch=${p}, attempt ${attempt + 1})`);
						continue;
					}

					if (p !== patch) {
						logger.info(`Using patch=${p} fallback for ${championAlias} ${lane} build (current patch has no data)`);
					}
					logger.info(
						`Parsed build for ${championAlias} ${lane}: ` +
							`start=[${build.startingItems.join(",")}] ` +
							`build=[${build.fullBuild.join(",")}]`,
					);

					await this.cache.set(key, build);
					return build;
				} catch (e) {
					logger.error(`Failed to fetch build for ${championAlias} ${lane} (patch=${p}, attempt ${attempt + 1}): ${e}`);
				}
			}
		}

		logger.error(`All patch attempts failed for ${championAlias} ${lane} build`);
		const fallback = await this.cache.getRaw(key);
		return fallback?.data ?? null;
	}

	/** Extract major.minor patch from Data Dragon version (e.g. "16.11.1" → "16.11"). */
	private getCurrentPatch(): string {
		const ddVersion = dataDragon.getVersion();
		const parts = ddVersion.split(".");
		return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : ddVersion;
	}

	// ─────────── Build extraction ───────────

	/**
	 * Classify a set of item IDs as an AP or AD build using DDragon tags.
	 * "SpellDamage" tag = AP signal; "Damage" tag = AD signal.
	 */
	private classifyBuildStyle(itemIds: number[]): "ap" | "ad" | "generic" {
		let ap = 0, ad = 0;
		for (const id of itemIds) {
			const tags = dataDragon.getItem(String(id))?.tags ?? [];
			if (tags.includes("SpellDamage")) ap++;
			if (tags.includes("Damage")) ad++;
		}
		if (ap > ad) return "ap";
		if (ad > ap) return "ad";
		return "generic";
	}

	/**
	 * Pick the most-played build entry matching a specific style.
	 * Falls back to most-played overall if no matching entry found.
	 */
	/**
	 * Pick the highest-WR build entry matching a specific style (AP/AD).
	 *
	 * Tries three tiers to avoid mixing AP/AD items for dual-style champions
	 * like Shaco:
	 *   1. Style-matching builds with the standard minGames threshold
	 *   2. Style-matching builds with relaxed threshold (games ≥ 5)
	 *   3. Overall best WR (last resort — only when zero builds match the style)
	 */
	private getBestSetForStyle(
		entries: [string, number, number][] | undefined,
		expectedLen: number,
		style: "ap" | "ad",
	): number[] {
		if (!entries || entries.length === 0) return [];

		const candidates = [...entries]
			.filter(([, games]) => games >= 5)
			.map(([ids, games, wins]) => ({
				items: ids.split("_").map(Number).filter((n) => !isNaN(n) && n > 0),
				games,
				wr: games > 0 ? wins / games : 0,
			}))
			.filter((e) => e.items.length >= Math.max(expectedLen - 1, 4));

		// All candidates that match the requested style
		const styleMatching = candidates
			.filter((e) => this.classifyBuildStyle(e.items) === style);

		// Tier 1: style-matching with standard minGames threshold
		const maxGames = candidates.length > 0 ? Math.max(...candidates.map((e) => e.games)) : 0;
		const minGames = Math.max(50, Math.min(500, Math.round(maxGames * 0.05)));

		const tier1 = styleMatching
			.filter((e) => e.games >= minGames)
			.sort((a, b) => b.wr - a.wr || b.games - a.games);

		if (tier1.length > 0 && tier1[0].items.length >= expectedLen) {
			return tier1[0].items;
		}

		// Tier 2: style-matching with relaxed threshold (any build ≥ 5 games)
		const tier2 = styleMatching
			.sort((a, b) => b.wr - a.wr || b.games - a.games);

		if (tier2.length > 0 && tier2[0].items.length >= expectedLen) {
			logger.warn(`Style "${style}" build used relaxed threshold (${tier2[0].games} games)`);
			return tier2[0].items;
		}

		// Tier 3: no builds match this style at all — fall back to overall best WR
		logger.warn(`No "${style}" builds found, falling back to overall best WR`);
		return this.getBestSet(entries, expectedLen);
	}

	/**
	 * Extract the best full build from the `build-itemset` API data.
	 *
	 * Strategy:
	 * 1. Full build: try the largest itemBootSet available (6 → 5 → 4, boots
	 *    included), then `itemSet5` (core without boots), then slot-by-slot
	 *    → when style is provided, prefer the highest-WR entry of that type
	 *    Since the boots rework (patch 16.15+), Lolalytics caps at itemBootSet5
	 *    because builds are 5 items + basic Boots.
	 * 2. Sanitize: replace removed tier-2 boot IDs with basic Boots (1001)
	 * 3. Starting items: inferred from build path + lane
	 */
	private extractBuild(sets: Record<string, [string, number, number][]>, style?: "ap" | "ad", lane?: string): ItemBuild | null {
		// ── Full build: largest boots-inclusive set available ──
		let fullBuild: number[] = [];
		for (const size of [6, 5, 4]) {
			const entries = sets[`itemBootSet${size}`];
			if (!entries || entries.length === 0) continue;
			fullBuild = style
				? this.getBestSetForStyle(entries, size, style)
				: this.getBestSet(entries, size);
			if (fullBuild.length >= 4) break;
		}

		// Try itemSet5 (5-item core without boots) if no boots-inclusive set worked
		if (fullBuild.length < 4) {
			const coreBuild = style
				? this.getBestSetForStyle(sets.itemSet5, 5, style)
				: this.getBestSet(sets.itemSet5, 5);
			if (coreBuild.length >= 4) {
				fullBuild = coreBuild;
			}
		}

		// Fallback: build slot-by-slot
		if (fullBuild.length < 4) {
			fullBuild = this.buildSlotBySlot(sets);
		}

		if (fullBuild.length === 0) return null;

		// ── Sanitize: replace removed tier-2 boots with basic boots ──
		fullBuild = this.sanitizeBoots(fullBuild);

		// ── Starting items: infer from build path + lane ──
		const startingItems = this.extractStartingItems(sets, fullBuild, lane);

		return { startingItems, fullBuild };
	}

	/**
	 * Replace removed tier-2 boot IDs with basic Boots (1001).
	 *
	 * Since the boots rework, tier-2 boots (Mercury's Treads, Plated Steelcaps,
	 * Berserker's Greaves, etc.) no longer exist as purchasable items — only
	 * basic Boots (1001) remain. Mid-lane gets upgrades through a quest.
	 *
	 * Lolalytics data may still reference old boot IDs from accumulated games.
	 * This method replaces the first old boot ID with 1001 and drops extras.
	 * If the build has no boots at all, inserts 1001 as the 2nd item.
	 */
	private sanitizeBoots(items: number[]): number[] {
		const BASIC_BOOTS = 1001;

		// Build a set of old tier-2 boot IDs from DDragon's "into" field on Boots
		const bootsData = dataDragon.getItem(String(BASIC_BOOTS));
		const oldBootIds = new Set((bootsData?.into ?? []).map(Number));

		let hasBoots = items.some(id => dataDragon.isBootsItem(id));

		if (oldBootIds.size > 0) {
			// Replace old boot IDs: first one → 1001, rest → removed
			let replaced = false;
			items = items.map(id => {
				if (!oldBootIds.has(id)) return id;
				if (!replaced && !hasBoots) {
					replaced = true;
					hasBoots = true;
					return BASIC_BOOTS;
				}
				return 0; // mark for removal
			}).filter(id => id > 0);
		}

		// Ensure basic boots are in the build if still missing
		if (!hasBoots && items.length > 0) {
			items.splice(Math.min(1, items.length), 0, BASIC_BOOTS);
		}

		return items;
	}

	/**
	 * Extract starting items from API data.
	 * Uses startSet if available, otherwise infers from lane + build path.
	 *
	 * Logic priority:
	 * 1. API startSet (if Lolalytics ever exposes it)
	 * 2. Jungle lane → jungle pet + HP pot
	 * 3. Support lane → support starter item
	 * 4. Tear build detection → Tear + 2 HP pots
	 * 5. Dark Seal detection → Dark Seal + HP pot
	 * 6. Lane + build style detection using DDragon tags
	 *
	 * Starting items are detected dynamically from DDragon so new Doran's items
	 * (e.g. Doran's Bow, Doran's Helm) are picked up automatically on patch day.
	 */
	private extractStartingItems(
		sets: Record<string, [string, number, number][]>,
		fullBuild: number[],
		lane?: string,
	): number[] {
		// Try startSet from API (if Lolalytics provides it)
		if (sets.startSet) {
			const best = this.getBestSet(sets.startSet, 1);
			if (best.length > 0) return best;
		}

		// ── Jungle lane: always jungle pet + HP pot ──
		if (lane === "jungle") {
			return [1103, 2003]; // Jungle pet + HP pot
		}

		// ── Support lane: starter is always the same, not very useful to show ──
		// Keep a basic fallback if the user manually scrolls to slot 0
		if (lane === "support") {
			return [3865, 2003]; // World Atlas + HP pot (current support starter)
		}

		// ── Tear build detection ──
		// If the build contains any Tear upgrade, start with Tear + 2 HP pots
		const TEAR_UPGRADES = new Set([
			3003, // Archangel's Staff
			3004, // Manamune
			3040, // Seraph's Embrace
			3042, // Muramana
			3119, // Winter's Approach
			3121, // Fimbulwinter
		]);
		if (fullBuild.some(id => TEAR_UPGRADES.has(id))) {
			return [3070, 2003, 2003]; // Tear of the Goddess + 2 HP pots
		}

		// ── Dark Seal detection ──
		// If the build is AP and includes Mejai's (3041), start with Dark Seal
		if (fullBuild.some(id => id === 3041)) {
			return [1082, 2003]; // Dark Seal + HP pot
		}

		// ── Infer from first item in build ──
		const firstItem = fullBuild[0];
		if (firstItem) {
			const cost = dataDragon.getItemCost(firstItem);
			// If first item is cheap enough to be a starting item itself
			if (cost > 0 && cost <= 500) return [firstItem, 2003];

			// Jungle items in build (shouldn't reach here if lane=jungle, but safety net)
			if (this.isJungleItem(firstItem)) return [1103, 2003];
		}

		// ── Detect build style and pick the best Doran's item ──
		const buildStyle = this.classifyBuildStyle(fullBuild);
		const starter = this.pickStarterItem(lane, buildStyle, fullBuild);
		return [starter, 2003];
	}

	/**
	 * Pick the best starting item ID based on lane, build style, and build path.
	 *
	 * For ADC/bottom: Doran's Bow (1086) is only recommended when the build
	 * contains attack speed items (excluding boots). Champions like Jhin or MF
	 * who build pure AD/crit/lethality get Doran's Blade (1055) instead.
	 */
	private pickStarterItem(lane?: string, buildStyle?: "ap" | "ad" | "generic", fullBuild?: number[]): number {
		// ── Bottom/ADC: Doran's Bow only for AS-focused builds ──
		if (lane === "bottom" || lane === "adc") {
			const bow = dataDragon.getItem("1086");
			if (bow && bow.gold.purchasable && bow.tags.includes("AttackSpeed") && fullBuild) {
				// Only use Doran's Bow if the build has non-boots attack speed items
				// (e.g., Phantom Dancer, Runaan's, RFC). Champions like Jhin who
				// build pure AD/crit without AS items prefer Doran's Blade.
				const hasAsItems = fullBuild.some(id => {
					if (dataDragon.isBootsItem(id)) return false;
					const tags = dataDragon.getItem(String(id))?.tags ?? [];
					return tags.includes("AttackSpeed");
				});
				if (hasAsItems) return 1086; // Doran's Bow
			}
			return 1055; // Doran's Blade
		}

		// ── AP builds: Doran's Ring ──
		if (buildStyle === "ap") return 1056;

		// ── Top lane ──
		if (lane === "top") {
			return 1055; // Doran's Blade (safe default for AD/bruiser/tank)
		}

		// ── Middle lane (AD — AP case already handled above) ──
		if (lane === "middle") {
			return 1055; // Doran's Blade
		}

		// ── Fallback: Doran's Blade ──
		return 1055;
	}

	/** Check if an item is a jungle starter/pet. */
	private isJungleItem(itemId: number): boolean {
		// Jungle items: Gustwalker/Scorchclaw/Mosstomper pets and their upgrades
		return (itemId >= 1101 && itemId <= 1104) || (itemId >= 1035 && itemId <= 1041);
	}

	/**
	 * Pick the best entry from a set by highest win rate, with a minimum
	 * games threshold that scales with total data available.
	 *
	 * Lolalytics website defaults to "Highest Win Build" view, so sorting
	 * by WR makes the plugin's recommendations match what users see there.
	 * Falls back to most-played if no entry meets the WR threshold.
	 */
	private getBestSet(entries: [string, number, number][] | undefined, expectedLen: number): number[] {
		if (!entries || entries.length === 0) return [];

		const parsed = [...entries]
			.map(([ids, games, wins]) => ({
				ids,
				games,
				wr: games > 0 ? wins / games : 0,
			}))
			.filter((e) => e.games >= 5);

		if (parsed.length === 0) return [];

		// Determine minimum games threshold: 5% of the most-played entry's games,
		// clamped to [50, 500]. This filters out noisy low-sample entries while
		// still allowing WR sorting among statistically meaningful builds.
		const maxGames = Math.max(...parsed.map((e) => e.games));
		const minGames = Math.max(50, Math.min(500, Math.round(maxGames * 0.05)));

		// Try highest WR with minimum games threshold
		const wrSorted = parsed
			.filter((e) => e.games >= minGames)
			.sort((a, b) => b.wr - a.wr || b.games - a.games);

		for (const entry of wrSorted) {
			const items = entry.ids.split("_").map(Number).filter((n) => !isNaN(n) && n > 0);
			if (items.length >= expectedLen) return items;
		}

		// Fallback: most-played (no minimum games threshold beyond 5)
		const gamesSorted = parsed.sort((a, b) => b.games - a.games);

		for (const entry of gamesSorted) {
			const items = entry.ids.split("_").map(Number).filter((n) => !isNaN(n) && n > 0);
			if (items.length >= expectedLen) return items;
		}

		if (gamesSorted.length > 0) {
			return gamesSorted[0].ids.split("_").map(Number).filter((n) => !isNaN(n) && n > 0);
		}

		return [];
	}

	/**
	 * Build a full item set slot-by-slot from itemSet1..5 + boots.
	 */
	private buildSlotBySlot(sets: Record<string, [string, number, number][]>): number[] {
		const result: number[] = [];
		const seen = new Set<number>();

		for (let slot = 1; slot <= 5; slot++) {
			const entries = sets[`itemSet${slot}`];
			if (!entries) continue;

			const sorted = [...entries]
				.map(([ids, games]) => ({ ids: ids.split("_").map(Number), games }))
				.filter((e) => e.games >= 3)
				.sort((a, b) => b.games - a.games);

			for (const entry of sorted) {
				const lastItem = entry.ids[entry.ids.length - 1];
				if (lastItem && !seen.has(lastItem)) {
					result.push(lastItem);
					seen.add(lastItem);
					break;
				}
			}
		}

		// Add boots from itemBootSet1
		const bootEntries = sets.itemBootSet1;
		if (bootEntries) {
			const boots = [...bootEntries]
				.map(([ids, games]) => ({ id: Number(ids), games }))
				.filter((e) => !isNaN(e.id) && e.games >= 5 && this.isBootsItem(e.id))
				.sort((a, b) => b.games - a.games);

			if (boots.length > 0 && !seen.has(boots[0].id)) {
				result.splice(1, 0, boots[0].id); // Insert as 2nd item
			}
		}

		return result;
	}

	/** Check if an item ID is a boots item (uses DDragon tags, future-proof). */
	private isBootsItem(itemId: number): boolean {
		return dataDragon.isBootsItem(itemId);
	}

	/**
	 * Convert a Game Client position (e.g., "TOP") to Lolalytics lane string.
	 */
	static toLolalyticsLane(gamePosition: string): string {
		const map: Record<string, string> = {
			TOP: "top",
			JUNGLE: "jungle",
			MIDDLE: "middle",
			BOTTOM: "bottom",
			UTILITY: "support",
		};
		return map[gamePosition] ?? "top";
	}

	/**
	 * Convert a Game Client champion name (e.g., "Master Yi") to Lolalytics alias.
	 * Uses the O(1) cached name index in DataDragon.
	 */
	static toAlias(championName: string): string {
		if (!championName) return "unknown";
		// O(1) lookup via DataDragon's cached name index
		const champ = dataDragon.getChampionByName(championName);
		if (champ) return champ.id.toLowerCase().replace(/['\s.]/g, "");
		// Fallback: strip accents/special chars and lowercase
		return championName
			.normalize("NFD")
			.replace(/[̀-ͯ]/g, "")
			.toLowerCase()
			.replace(/['\s.]/g, "");
	}

	/**
	 * Clear the cache (useful when starting a new game).
	 */
	clearCache(): void {
		this.cache.clear().catch(() => {});
	}

	/** Flush cache to disk (call on shutdown). */
	async flushCache(): Promise<void> {
		await this.cache.flush();
	}
}

// Singleton instance
export const itemBuilds = new ItemBuilds();
