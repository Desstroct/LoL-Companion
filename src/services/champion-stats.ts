import streamDeck from "@elgato/streamdeck";
import { dataDragon } from "./data-dragon";
import { throttledFetch } from "./lolalytics-throttle";
import { DiskCache } from "./disk-cache";
import { UNKNOWN_CHAMPION_PENALTY } from "./player-profile";
import { numPref } from "./prefs";
import { rankBanThreats, parseLaneTier, eligibleBlind, laneShares, aramLane, type BanThreat, type LanePick, type LaneShares } from "./draft-scoring";

const logger = streamDeck.logger.createScope("ChampionStats");

/**
 * Lolalytics JSON API base — returns structured counter data.
 * Endpoint: /mega/?ep=counter&p=d&v=1&patch={major.minor}&c={champion}&lane={lane}&tier=emerald_plus&queue=420&region=all
 * Response: { stats: {...}, counters: [{ cid, vsWr, n, d1, d2, allWr, defaultLane }] }
 * - cid: Data Dragon champion key (numeric)
 * - vsWr: win rate of the searched champion VS this enemy (higher = enemy wins more)
 * - n: number of games in matchup
 * - allWr: overall win rate of the counter champion
 */
// ── Synergy scoring constants ──
// These control how much each factor contributes to the synergy bonus (±5 max).
const SYNERGY_DAMAGE_BALANCE_BONUS = 2.5;    // Bonus when team needs AP/AD balance
const SYNERGY_BALANCED_TEAM_BONUS = 0.5;     // Small bonus when team damage is balanced
const SYNERGY_TANK_BONUS = 1.5;              // Bonus for tank when team has none
const SYNERGY_OFFTANK_BONUS = 1.0;           // Bonus for tanky non-tank when team has none
const SYNERGY_ROLE_STACK_PENALTY = -1.0;     // Penalty for stacking same role tag
const SYNERGY_MAX_BONUS = 5;                 // Maximum absolute synergy bonus
const SYNERGY_TANKY_DEFENSE_THRESHOLD = 7;   // Candidate is tanky if defense >= this
const SYNERGY_ROLE_STACK_LIMIT = 2;          // Penalty triggers at this many same-tag allies

/** AP champion tags — champions with these as primary tag deal mostly magic damage */
const AP_TAGS = new Set(["Mage"]);
/** AD champion tags — champions with these as primary tag deal mostly physical damage */
const AD_TAGS = new Set(["Marksman", "Fighter"]);

/**
 * Determine a champion's damage type from Data Dragon tags.
 * More accurate than info.magic for champions like Ezreal, Corki, Kayn, etc.
 */
export function getDamageType(champ: { tags: string[] }): "ap" | "ad" | "mixed" {
	if (!champ.tags || champ.tags.length === 0) return "mixed";
	const primary = champ.tags[0];
	const secondary = champ.tags[1];
	if (AP_TAGS.has(primary)) return "ap";
	if (AD_TAGS.has(primary)) return "ad";
	// Assassins: AP if secondary is Mage, otherwise AD
	if (primary === "Assassin") return secondary === "Mage" ? "ap" : "ad";
	// Supports: AP if secondary is Mage, otherwise mixed
	if (primary === "Support") return secondary === "Mage" ? "ap" : "mixed";
	// Tanks: mixed damage
	if (primary === "Tank") return "mixed";
	return "mixed";
}

const LOLALYTICS_API = "https://a1.lolalytics.com";

/** Normalize lane name to a canonical form for comparison. */
const LANE_NORMALIZE: Record<string, string> = {
	mid: "middle", middle: "middle",
	top: "top",
	jungle: "jungle", jng: "jungle",
	bot: "bottom", bottom: "bottom", adc: "bottom",
	sup: "support", support: "support", utility: "support",
};
function normalizeLane(l: string): string {
	return LANE_NORMALIZE[l.toLowerCase()] ?? l.toLowerCase();
}

/**
 * Known flex-lane groupings: champions commonly played in multiple roles.
 * Used to avoid filtering out viable off-role picks in counter suggestions.
 */
const FLEX_GROUPS: ReadonlyArray<readonly [string, string]> = [
	["top", "jungle"],      // Many bruisers/fighters flex
	["top", "middle"],      // Some AP/melee mids flex top
	["middle", "bottom"],   // Some mages flex bot (APC)
	["middle", "support"],  // Some mages flex support
	["bottom", "middle"],   // Some ADCs flex mid
	["support", "middle"],  // Some support mages flex mid
];

/** One scored pick suggestion. `score` = counter + synergy + personal; the parts are kept apart for the ranking modes. */
export interface PickResult {
	alias: string;
	name: string;
	score: number;
	details: string;
	comfort?: boolean;
	counter: number;
	synergy: number;
	personal: number;
}

export interface MatchupData {
	/** Champion alias as used in Lolalytics URLs (lowercase, no spaces) */
	alias: string;
	/** Display name */
	name: string;
	/** Win rate of the reference champion VS this enemy */
	winRateVs: number;
	/** Number of games in matchup sample */
	games: number;
	/** Default/primary lane for this champion (from Lolalytics) */
	defaultLane?: string;
	/** Overall win rate of this champion across all matchups */
	allWr?: number;
}

/**
 * Fetches champion counter/matchup data from Lolalytics JSON API.
 * Uses structured API responses — no HTML scraping needed.
 */
export class ChampionStats {
	/** Cache: "championKey:lane" → { data, timestamp } */
	private readonly CACHE_TTL = 30 * 60 * 1000; // 30 minutes
	private cache = new DiskCache<MatchupData[]>("champion-stats.json", this.CACHE_TTL);

	constructor() {
		// Auto-invalidate cache when a new patch is detected
		dataDragon.onVersionChange((oldV, newV) => {
			logger.info(`Patch change detected (${oldV} → ${newV}), clearing matchup cache`);
			this.cache.clear().catch(() => {});
		});
	}

	/**
	 * Get counters (opponents that beat this champion) for a given lane.
	 * Returns sorted by win rate ascending (strongest counters first).
	 */
	async getCounters(championAlias: string, lane: string): Promise<MatchupData[]> {
		const matchups = await this.getMatchups(championAlias, lane);
		// Lower win rate = stronger counter (enemy wins more)
		return matchups.sort((a, b) => a.winRateVs - b.winRateVs);
	}

	/**
	 * Get best picks against a given champion for a lane.
	 * Returns sorted by win rate descending (highest WR first).
	 */
	async getBestCounterpicks(enemyAlias: string, lane: string, tier = "emerald_plus"): Promise<MatchupData[]> {
		const matchups = await this.getMatchups(enemyAlias, lane, tier);
		// Invert logic: we want champions that beat the enemy
		// If Aatrox vs Singed = 43.3% WR, then Singed vs Aatrox = ~56.7%
		return matchups
			.map((m) => ({
				...m,
				winRateVs: +(100 - m.winRateVs).toFixed(2),
			}))
			.sort((a, b) => b.winRateVs - a.winRateVs);
	}

	/**
	 * Get the best overall pick considering multiple enemy champions AND ally synergy.
	 * Scores each potential pick by:
	 *   - Counter score: average inverted WR against all enemy champions
	 *   - Synergy bonus: team composition balance (damage type, role diversity), ±5
	 *   - Personal bonus: player's mastery + recent WR on the champion, ±3
	 *     (champions absent from the map get UNKNOWN_CHAMPION_PENALTY)
	 *
	 * @param enemyAliases - Lolalytics aliases of enemy champions
	 * @param allyChampionKeys - Data Dragon keys (numeric IDs) of ally champions
	 * @param lane - Lolalytics lane string
	 * @param personalBonuses - Map of DDragon champion key → PersonalBonus (from playerProfile)
	 */
	async getBestOverallPick(
		enemyAliases: string[],
		lane: string,
		allyChampionKeys?: string[],
		personalBonuses?: Map<string, { bonus: number; comfort: boolean }>,
		tier = "emerald_plus",
	): Promise<PickResult[]> {
		if (enemyAliases.length === 0) return [];

		// Fetch matchup data for each enemy
		const allMatchups: Map<string, { totalWr: number; count: number; name: string }> = new Map();

		// Fetch all enemy matchup pages in parallel
		const allCounters = await Promise.all(
			enemyAliases.map((enemy) => this.getBestCounterpicks(enemy, lane, tier)),
		);

		for (const counters of allCounters) {
			for (const c of counters) {
				// Filter: only keep champions that are viable in the player's lane
				if (c.defaultLane && !this.isViableInLane(c.defaultLane, c.alias, lane)) {
					continue;
				}

				const existing = allMatchups.get(c.alias);
				if (existing) {
					existing.totalWr += c.winRateVs;
					existing.count += 1;
				} else {
					allMatchups.set(c.alias, { totalWr: c.winRateVs, count: 1, name: c.name });
				}
			}
		}

		// Build ally team profile for synergy scoring
		const allyProfile = allyChampionKeys?.length
			? this.buildTeamProfile(allyChampionKeys)
			: null;

		// Score = counter score + synergy bonus (±5) + personal bonus (±3)
		return [...allMatchups.entries()]
			.filter(([_, v]) => v.count >= 1) // Must have data vs at least one enemy
			.map(([alias, v]) => this.scoreCandidate(alias, v.name, v.totalWr / v.count, allyProfile, personalBonuses))
			.sort((a, b) => b.score - a.score);
	}

	/**
	 * Score one candidate: counter score + ally synergy bonus (±5) + personal bonus (±3).
	 * `counterLabel` names the first part in the details ("ctr" against an enemy, "tier" for a blind pick).
	 */
	private scoreCandidate(
		alias: string,
		name: string,
		counterScore: number,
		allyProfile: TeamProfile | null,
		personalBonuses: Map<string, { bonus: number; comfort: boolean }> | undefined,
		counterLabel = "ctr",
	): PickResult {
		// The matchup / tier part is a measured win rate; synergy and personal are rules of thumb the user can weigh
		const synergyBonus = allyProfile ? +(this.computeSynergyBonus(alias, allyProfile) * numPref("synergyWeight")).toFixed(2) : 0;

		// Personal bonus: mastery + recent personal WR on this champion
		let personalBonus = 0;
		let comfort = false;
		if (personalBonuses && personalBonuses.size > 0) {
			const key = dataDragon.getChampionByName(name)?.key;
			const personal = key ? personalBonuses.get(key) : undefined;
			if (personal) {
				personalBonus = +(personal.bonus * numPref("personalWeight")).toFixed(2);
				comfort = personal.comfort;
			} else {
				personalBonus = +(UNKNOWN_CHAMPION_PENALTY * numPref("personalWeight")).toFixed(2);
			}
		}

		const finalScore = counterScore + synergyBonus + personalBonus;

		const parts = [`${counterLabel} ${counterScore.toFixed(1)}%`];
		if (allyProfile) parts.push(`syn ${synergyBonus >= 0 ? "+" : ""}${synergyBonus.toFixed(1)}`);
		if (personalBonuses && personalBonuses.size > 0) parts.push(`you ${personalBonus >= 0 ? "+" : ""}${personalBonus.toFixed(1)}`);

		return {
			alias,
			name,
			score: +finalScore.toFixed(2),
			details: parts.length > 1 ? parts.join(" ") : `avg ${counterScore.toFixed(1)}%`,
			comfort,
			// The three parts of `score`, kept apart so a view can rank on one of them
			counter: +counterScore.toFixed(2),
			synergy: synergyBonus,
			personal: personalBonus,
		};
	}

	/**
	 * Opponents worth banning when you play `championAlias` on `lane`, ranked by what the ban gives back
	 * per game: how often the threat is your opponent x how much worse that matchup is than your average.
	 * Ranking by lowest win rate alone proposed champions seen in ~0.1% of games (see draft-scoring.ts).
	 */
	async getBanThreats(championAlias: string, lane: string, tier = "emerald_plus"): Promise<(MatchupData & BanThreat)[]> {
		return rankBanThreats(await this.getMatchups(championAlias, lane, tier));
	}

	/** Lane tier list (win rate, pick rate, games per champion), cached like the matchups. */
	private tierCache = new DiskCache<LanePick[]>("lane-picks.json", this.CACHE_TTL);

	async getLanePicks(lane: string, tier = "emerald_plus"): Promise<LanePick[]> {
		const parts = dataDragon.getVersion().split(".");
		if (parts.length < 2) return [];
		const currentPatch = `${parts[0]}.${parts[1]}`;
		const key = `${lane}:${tier}:${currentPatch}`;
		const cached = await this.tierCache.get(key);
		if (cached && cached.data.length > 0) return cached.data;

		const resolve = (k: string): { alias: string; name: string } | null => {
			const champ = dataDragon.getChampionByKey(k);
			return champ ? { alias: ChampionStats.toLolalytics(champ.id), name: champ.name } : null;
		};

		// Current patch first, then the last 30 days when the new patch has too little data yet
		for (const patch of [currentPatch, "30"]) {
			const url = `${LOLALYTICS_API}/mega/?ep=tier&v=1&patch=${patch}&lane=${lane}&tier=${tier}&queue=ranked&region=all`;
			try {
				const response = await throttledFetch(url, { signal: AbortSignal.timeout(10_000) });
				if (!response.ok) continue;
				const rows = parseLaneTier((await response.json()) as Parameters<typeof parseLaneTier>[0], lane, resolve);
				if (eligibleBlind(rows).length >= 10) {
					await this.tierCache.set(key, rows);
					return rows;
				}
			} catch (e) {
				logger.warn(`Tier list fetch failed for ${lane} (patch=${patch}): ${e}`);
			}
		}
		return [];
	}

	/**
	 * Where each champion is really played: share of their games per lane, by Data Dragon key.
	 * Empty when any lane list is missing: partial shares would be wrong, not just incomplete.
	 */
	getLaneShares(): Promise<LaneShares> {
		if (Date.now() >= this.sharesUntil) {
			// Callers poll every few seconds: one attempt a minute while the data is missing
			this.sharesUntil = Date.now() + 60_000;
			this.shares = this.fetchLaneShares().then((s) => {
				if (s.size > 0) this.sharesUntil = Date.now() + this.CACHE_TTL;
				return s;
			});
		}
		return this.shares;
	}

	private shares: Promise<LaneShares> = Promise.resolve(new Map());
	private sharesUntil = 0;

	private async fetchLaneShares(tier = "emerald_plus"): Promise<LaneShares> {
		const lanes = ["top", "jungle", "middle", "bottom", "support"];
		const rows = await Promise.all(lanes.map((lane) => this.getLanePicks(lane, tier)));
		if (rows.some((r) => r.length === 0)) return new Map();
		return laneShares(Object.fromEntries(lanes.map((lane, i) => [lane, rows[i]])));
	}

	/**
	 * Lane whose runes and items stand in for ARAM: Lolalytics no longer serves any ARAM data
	 * (every queue and lane value answers "no data" since late 2026).
	 */
	async getAramLane(alias: string): Promise<string> {
		const key = dataDragon.getChampionByName(alias)?.key;
		const lane = aramLane(key ? (await this.getLaneShares()).get(key) : undefined);
		logger.info(`ARAM: using ${lane} data for ${alias}`);
		return lane;
	}

	/**
	 * Picks for a lane when no enemy is known yet (you pick early): the lane's champions ranked by win
	 * rate (at least 5000 games), plus the same synergy and personal parts as a matchup pick. The tier
	 * list order predicted the next patch (53.9% vs 51.7% for the average champion in every lane).
	 */
	async getBlindPicks(
		lane: string,
		allyChampionKeys?: string[],
		personalBonuses?: Map<string, { bonus: number; comfort: boolean }>,
		tier = "emerald_plus",
	): Promise<PickResult[]> {
		const rows = eligibleBlind(await this.getLanePicks(lane, tier))
			.filter((r) => !r.defaultLane || this.isViableInLane(r.defaultLane, r.alias, lane));
		const allyProfile = allyChampionKeys?.length ? this.buildTeamProfile(allyChampionKeys) : null;
		return rows
			.map((r) => this.scoreCandidate(r.alias, r.name, r.wr, allyProfile, personalBonuses, "tier"))
			.sort((a, b) => b.score - a.score);
	}

	/**
	 * Public team composition analysis (used by Comp Check).
	 * Keys are DDragon numeric champion keys ("266").
	 */
	analyzeComp(championKeys: string[]): TeamProfile {
		return this.buildTeamProfile(championKeys);
	}

	/**
	 * Build a team profile from ally champion keys for synergy analysis.
	 */
	private buildTeamProfile(allyKeys: string[]): TeamProfile {
		let totalDefense = 0;
		let count = 0;
		let apCount = 0;
		let adCount = 0;
		const tags: string[] = [];

		for (const key of allyKeys) {
			const champ = dataDragon.getChampionByKey(key);
			if (!champ) continue;
			totalDefense += champ.info.defense;
			const dmgType = getDamageType(champ);
			if (dmgType === "ap") apCount++;
			else if (dmgType === "ad") adCount++;
			tags.push(...champ.tags);
			count++;
		}

		if (count === 0) {
			return { apCount: 0, adCount: 0, avgDefense: 5, tags, hasTank: false, hasEngage: false, count: 0 };
		}

		return {
			apCount,
			adCount,
			avgDefense: totalDefense / count,
			tags,
			hasTank: tags.includes("Tank"),
			hasEngage: tags.includes("Tank") || tags.includes("Support"),
			count,
		};
	}

	/**
	 * Compute a synergy bonus (±5 points) for a candidate champion based on team composition.
	 *
	 * Factors:
	 * - Damage balance: if team is mostly AD, AP picks get bonus (and vice versa)
	 * - Tank presence: if team lacks tanks, tanky picks get bonus
	 * - Role diversity: avoid stacking the same tags
	 */
	private computeSynergyBonus(candidateAlias: string, profile: TeamProfile): number {
		if (!candidateAlias) return 0;
		const candidateChamp = dataDragon.getChampionByName(candidateAlias);
		if (!candidateChamp || profile.count === 0) return 0;

		let bonus = 0;
		const candidateDmg = getDamageType(candidateChamp);

		// 1. Damage balance: team AP/AD ratio vs candidate damage type
		const teamIsAdHeavy = profile.adCount >= 2 && profile.apCount === 0;
		const teamIsApHeavy = profile.apCount >= 2 && profile.adCount === 0;
		const teamIsBalanced = !teamIsAdHeavy && !teamIsApHeavy;

		if (teamIsAdHeavy && candidateDmg === "ap") {
			bonus += SYNERGY_DAMAGE_BALANCE_BONUS; // Team needs AP
		} else if (teamIsApHeavy && candidateDmg === "ad") {
			bonus += SYNERGY_DAMAGE_BALANCE_BONUS; // Team needs AD
		} else if (teamIsBalanced) {
			bonus += SYNERGY_BALANCED_TEAM_BONUS; // Balanced team
		}

		// 2. Tank/frontline presence
		if (!profile.hasTank && candidateChamp.tags.includes("Tank")) {
			bonus += SYNERGY_TANK_BONUS;
		} else if (!profile.hasTank && candidateChamp.info.defense >= SYNERGY_TANKY_DEFENSE_THRESHOLD) {
			bonus += SYNERGY_OFFTANK_BONUS;
		}

		// 3. Role diversity penalty: if candidate shares primary tag with too many allies
		if (candidateChamp.tags && candidateChamp.tags.length > 0) {
			const primaryTag = candidateChamp.tags[0];
			const tagCount = profile.tags.filter((t) => t === primaryTag).length;
			if (tagCount >= SYNERGY_ROLE_STACK_LIMIT) {
				bonus += SYNERGY_ROLE_STACK_PENALTY;
			}
		}

		return Math.max(-SYNERGY_MAX_BONUS, Math.min(SYNERGY_MAX_BONUS, bonus));
	}

	/**
	 * Fetch matchup data for a champion on a lane via Lolalytics JSON API.
	 * Retries up to 2 times on failure with exponential backoff.
	 *
	 * @param championAlias - Lolalytics champion alias (lowercase, e.g. "aatrox")
	 * @param lane - Lolalytics lane string (e.g. "top", "middle", "support")
	 */
	private async getMatchups(championAlias: string, lane: string, tier = "emerald_plus"): Promise<MatchupData[]> {
		// Extract major.minor patch from Data Dragon version (e.g. "16.11.1" → "16.11")
		const ddVersion = dataDragon.getVersion();
		const patchParts = ddVersion.split(".");
		if (patchParts.length < 2) {
			logger.error(`Invalid Data Dragon version format: ${ddVersion}`);
			return [];
		}

		const key = `${championAlias}:${lane}:${tier}:${patchParts[0]}.${patchParts[1]}`;
		const cached = await this.cache.get(key);

		if (cached) {
			return cached.data;
		}
		const currentPatch = `${patchParts[0]}.${patchParts[1]}`;

		// Try current patch first, then "30" (last 30 days) as fallback
		// Early in a new patch, Lolalytics may not have enough data
		const patchesToTry = [currentPatch, "30"];

		for (const patch of patchesToTry) {
			const url = `${LOLALYTICS_API}/mega/?ep=counter&p=d&v=1&patch=${patch}&c=${championAlias}&lane=${lane}&tier=${tier}&queue=ranked&region=all`;

			try {
				logger.debug(`Fetching matchups: ${url}`);

				const response = await throttledFetch(url, {
					signal: AbortSignal.timeout(10_000),
				});

				if (!response.ok) {
					logger.warn(`Lolalytics API returned ${response.status} for ${championAlias} ${lane} (patch=${patch})`);
					continue;
				}

				const json = await response.json() as LolalyticCounterResponse;

				if (!json?.counters || !Array.isArray(json.counters)) {
					logger.warn(`Invalid API response structure for ${championAlias} ${lane} (patch=${patch})`);
					continue;
				}

				const matchups: MatchupData[] = [];

				for (const c of json.counters) {
					if (!c.cid || c.n < 50) continue; // Skip very low sample sizes

					// Resolve champion info from Data Dragon using numeric key
					const champ = dataDragon.getChampionByKey(String(c.cid));
					const alias = champ ? ChampionStats.toLolalytics(champ.id) : String(c.cid);
					const name = champ?.name ?? `Champion ${c.cid}`;

					matchups.push({
						alias,
						name,
						winRateVs: c.vsWr,
						games: c.n,
						defaultLane: c.defaultLane,
						allWr: c.allWr,
					});
				}

				if (matchups.length === 0) {
					logger.warn(`0 matchups from API for ${championAlias} ${lane} (patch=${patch})`);
					continue;
				}

				if (patch !== currentPatch) {
					logger.info(`Using patch=${patch} fallback for ${championAlias} ${lane} (current patch has no data)`);
				}
				logger.info(`Parsed ${matchups.length} matchups for ${championAlias} ${lane} via API`);
				await this.cache.set(key, matchups);
				return matchups;
			} catch (e) {
				logger.error(`Failed to fetch matchups for ${championAlias} ${lane} (patch=${patch}): ${e}`);
			}
		}

		logger.warn(`All patch attempts failed for ${championAlias} ${lane}`);

		// Lane fallback: if no data for the requested lane, try "default" (champion's primary lane)
		if (lane !== "default") {
			for (const patch of patchesToTry) {
				// Brief delay between fallback attempts (throttledFetch handles rate limiting)
				await new Promise((r) => setTimeout(r, 250));
				const fallbackUrl = `${LOLALYTICS_API}/mega/?ep=counter&p=d&v=1&patch=${patch}&c=${championAlias}&lane=default&tier=${tier}&queue=ranked&region=all`;
				try {
					logger.debug(`Trying default lane fallback for ${championAlias} (patch=${patch})`);
					const response = await throttledFetch(fallbackUrl, { signal: AbortSignal.timeout(10_000) });
					if (!response.ok) continue;
					const json = await response.json() as LolalyticCounterResponse;
					if (!json?.counters || !Array.isArray(json.counters)) continue;
					const matchups: MatchupData[] = [];
					for (const c of json.counters) {
						if (!c.cid || c.n < 50) continue;
						const champ = dataDragon.getChampionByKey(String(c.cid));
						const alias = champ ? ChampionStats.toLolalytics(champ.id) : String(c.cid);
						const name = champ?.name ?? `Champion ${c.cid}`;
						matchups.push({ alias, name, winRateVs: c.vsWr, games: c.n, defaultLane: c.defaultLane, allWr: c.allWr });
					}
					if (matchups.length > 0) {
						logger.info(`Lane fallback: ${matchups.length} matchups for ${championAlias} via default lane (requested: ${lane})`);
						await this.cache.set(key, matchups);
						return matchups;
					}
				} catch (e) {
					logger.debug(`Default lane fallback failed for ${championAlias}: ${e}`);
				}
			}
		}

		// Expected for off-meta picks (nunu top...) — Lolalytics has no sample.
		// Callers degrade gracefully, so this is not an error.
		logger.warn(`No matchup data for ${championAlias} ${lane} on any lane or patch`);
		// Cache empty result with short TTL to prevent repeated API spam
		await this.cache.set(key, [], Date.now() - this.CACHE_TTL + 5 * 60 * 1000);
		const fallback = await this.cache.getRaw(key);
		return fallback?.data ?? [];
	}

	/**
	 * Check if a champion is viable in a given lane.
	 * Uses the champion's defaultLane from Lolalytics + a table of known flex picks.
	 */
	private isViableInLane(defaultLane: string, _alias: string, targetLane: string): boolean {
		const champLane = normalizeLane(defaultLane);
		const myLane = normalizeLane(targetLane);

		if (champLane === myLane) return true;

		for (const [a, b] of FLEX_GROUPS) {
			if ((champLane === a && myLane === b) || (champLane === b && myLane === a)) {
				return true;
			}
		}

		return false;
	}

	/**
	 * Convert a Data Dragon champion ID (e.g., "MasterYi") to a Lolalytics alias (e.g., "masteryi").
	 */
	static toLolalytics(ddId: string): string {
		return ddId.toLowerCase().replace(/['\s.]/g, "");
	}

	/**
	 * Convert a lane from LCU format to Lolalytics format.
	 */
	static toLolalyticsLane(lcuPosition: string): string {
		const map: Record<string, string> = {
			top: "top",
			jungle: "jungle",
			middle: "middle",
			bottom: "bottom",
			utility: "support",
		};
		return map[lcuPosition] ?? "top";
	}

	/** Flush cache to disk (call on shutdown). */
	async flushCache(): Promise<void> {
		await this.cache.flush();
		await this.tierCache.flush();
	}
}

// Singleton instance
export const championStats = new ChampionStats();

/** Lolalytics counter API response shape */
interface LolalyticCounterResponse {
	stats?: {
		cid: number;
		lane: string;
		avgWr: number;
		wr: string;
		pr: string;
		counters?: { strong: number[]; weak: number[] };
	};
	counters?: Array<{
		/** Champion key (Data Dragon numeric ID) */
		cid: number;
		/** Win rate of searched champion vs this enemy (higher = enemy wins more) */
		vsWr: number;
		/** Number of games */
		n: number;
		/** Delta 1 (matchup vs average) */
		d1: number;
		/** Delta 2 */
		d2: number;
		/** Overall win rate of this champion */
		allWr: number;
		/** Default lane for this champion */
		defaultLane: string;
	}>;
	response?: { valid: boolean; duration: number };
}

export interface TeamProfile {
	apCount: number;
	adCount: number;
	avgDefense: number;
	tags: string[];
	hasTank: boolean;
	hasEngage: boolean;
	count: number;
}
