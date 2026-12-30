import streamDeck from "@elgato/streamdeck";
import { dataDragon } from "./data-dragon";
import { loadBest, lolalyticsAlias, STATS_TTL } from "./lolalytics";
import { DiskCache } from "./disk-cache";
import { UNKNOWN_CHAMPION_PENALTY } from "./player-profile";
import { numPref } from "./prefs";
import { DEFAULT_STATS_TIER } from "./rank-utils";
import { toLane, type Lane } from "./my-lane";
import { rankBanThreats, poolBanThreats, laneBanThreats, parseLaneTier, eligibleBlind, laneShares, aramLane, isLanePick, laneOffset, scaleOffset, type BanThreat, type LanePick, type LaneShares } from "./draft-scoring";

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

/** Games of a champion in one rank before its opponents there say more than those of emerald_plus. */
const MIN_OWN_TIER_GAMES = 5000;

/** One scored pick suggestion. `score` = counter + synergy + personal; the parts are kept apart for the ranking modes. */
export interface PickResult {
	alias: string;
	name: string;
	score: number;
	details: string;
	comfort?: boolean;
	/** Too few games against this opponent: `counter` is the win rate in the lane */
	noMatchup?: boolean;
	/** Games behind `counter`; missing when no opponent is known */
	games?: number;
	counter: number;
	synergy: number;
	personal: number;
}

export interface MatchupData {
	/** Champion alias as used in Lolalytics URLs (lowercase, no spaces) */
	alias: string;
	/** Display name */
	name: string;
	/** Win rate of the reference champion VS this enemy, 50 = even (see scaleOffset) */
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
	private readonly CACHE_TTL = STATS_TTL;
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
	 * Get the best overall pick against one or more enemy champions.
	 * Scores each potential pick by:
	 *   - Counter score: average inverted WR against all enemy champions
	 *   - Personal bonus: player's mastery + recent WR on the champion, ±3
	 *     (champions absent from the map get UNKNOWN_CHAMPION_PENALTY)
	 *
	 * @param enemyAliases - Lolalytics aliases of enemy champions
	 * @param lane - Lolalytics lane string
	 * @param personalBonuses - Map of DDragon champion key → PersonalBonus (from playerProfile)
	 */
	async getBestOverallPick(
		enemyAliases: string[],
		lane: string,
		personalBonuses?: Map<string, { bonus: number; comfort: boolean }>,
		tier = "emerald_plus",
	): Promise<PickResult[]> {
		if (enemyAliases.length === 0) return [];

		// Fetch matchup data for each enemy
		const allMatchups: Map<string, { totalWr: number; count: number; games: number; name: string }> = new Map();

		// Fetch all enemy matchup pages in parallel
		const [rows, shares] = await Promise.all([this.getLanePicks(lane, tier), this.getLaneShares()]);
		const inLane = new Map(rows.map((r) => [r.alias, r]));
		const allCounters = await Promise.all(
			enemyAliases.map((enemy) => this.getBestCounterpicks(enemy, lane, tier)),
		);

		for (const counters of allCounters) {
			for (const c of counters) {
				// Filter: only keep champions that are viable in the player's lane
				const key = dataDragon.getChampionByName(c.name)?.key ?? "";
				if (!isLanePick({ key, pr: inLane.get(c.alias)?.pr ?? 0, defaultLane: c.defaultLane }, lane, shares)) {
					continue;
				}

				const existing = allMatchups.get(c.alias);
				if (existing) {
					existing.totalWr += c.winRateVs;
					existing.count += 1;
					existing.games += c.games;
				} else {
					allMatchups.set(c.alias, { totalWr: c.winRateVs, count: 1, games: c.games, name: c.name });
				}
			}
		}

		// Score = counter score + personal bonus (±3); team-effects.ts adds the team part
		return [...allMatchups.entries()]
			.filter(([_, v]) => v.count >= 1) // Must have data vs at least one enemy
			.map(([alias, v]) => ({ ...this.scoreCandidate(alias, v.name, v.totalWr / v.count, personalBonuses), games: v.games }))
			.sort((a, b) => b.score - a.score);
	}

	/**
	 * Score one candidate: counter score + personal bonus (±3). The team part starts at 0.
	 * `counterLabel` names the first part in the details ("ctr" against an enemy, "tier" for a blind pick).
	 */
	private scoreCandidate(
		alias: string,
		name: string,
		counterScore: number,
		personalBonuses: Map<string, { bonus: number; comfort: boolean }> | undefined,
		counterLabel = "ctr",
	): PickResult {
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

		const finalScore = counterScore + personalBonus;

		const parts = [`${counterLabel} ${counterScore.toFixed(1)}%`];
		if (personalBonuses && personalBonuses.size > 0) parts.push(`you ${personalBonus >= 0 ? "+" : ""}${personalBonus.toFixed(1)}`);

		return {
			alias,
			name,
			score: +finalScore.toFixed(2),
			details: parts.length > 1 ? parts.join(" ") : `avg ${counterScore.toFixed(1)}%`,
			comfort,
			// The three parts of `score`, kept apart so a view can rank on one of them
			counter: +counterScore.toFixed(2),
			synergy: 0,
			personal: personalBonus,
		};
	}

	/**
	 * Opponents worth banning when you play `championAlias` on `lane`, ranked by what the ban gives back
	 * per game: how often the threat is your opponent x how much worse that matchup is than your average.
	 * Ranking by lowest win rate alone proposed champions seen in ~0.1% of games (see draft-scoring.ts).
	 * With the player's own rank up to Gold, three bans give back more (28 champion lanes, 16.23 to 16.24):
	 * Iron +0.19, Bronze +0.18, Silver +0.10, Gold +0.05 points a game, 2 to 6 standard errors.
	 */
	async getBanThreats(championAlias: string, lane: string, tier = "emerald_plus"): Promise<(MatchupData & BanThreat)[]> {
		return rankBanThreats(await this.banMatchups(championAlias, lane, tier));
	}

	private async banMatchups(championAlias: string, lane: string, tier: string): Promise<MatchupData[]> {
		const own = await this.getMatchups(championAlias, lane, tier);
		const enough = own.reduce((t, m) => t + m.games, 0) >= MIN_OWN_TIER_GAMES;
		return tier === DEFAULT_STATS_TIER || enough ? own : this.getMatchups(championAlias, lane);
	}

	/** Bans before a champion is declared, for the ones you may play. */
	async getPoolBans(pool: string[], lane: string, tier = DEFAULT_STATS_TIER): Promise<BanThreat[]> {
		return poolBanThreats(await Promise.all(pool.map((alias) => this.banMatchups(alias, lane, tier))));
	}

	/** Bans when nothing is known of your champions. */
	async getLaneBans(lane: string, tier = DEFAULT_STATS_TIER): Promise<BanThreat[]> {
		const own = laneBanThreats(await this.getLanePicks(lane, tier));
		return own.length > 0 || tier === DEFAULT_STATS_TIER ? own : laneBanThreats(await this.getLanePicks(lane));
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

		const best = await loadBest(tier === DEFAULT_STATS_TIER ? `tiers:${lane}` : `tiers:${lane}:${tier}`, currentPatch, `ep=tier&lane=${lane}`, (json: Parameters<typeof parseLaneTier>[0]) => {
			const rows = parseLaneTier(json, lane, resolve);
			return eligibleBlind(rows).length >= 10 ? { data: rows, games: rows.reduce((s, r) => s + r.games, 0) } : null;
		}, tier);
		if (!best) return (await this.tierCache.fallback(key)) ?? [];
		await this.tierCache.set(key, best.data, best.timestamp);
		return best.data;
	}

	/** Ask for new data on the next use; the old one stays until it arrives. */
	async markStale(prefix?: string): Promise<void> {
		await Promise.all([this.cache.markStale(prefix), this.tierCache.markStale(prefix)]);
		this.sharesUntil = 0;
	}

	/**
	 * Where each champion is really played: share of their games per lane, by Data Dragon key.
	 * Empty when any lane list is missing: partial shares would be wrong, not just incomplete.
	 */
	getLaneShares(): Promise<LaneShares> {
		// Without the champion list every answer would be empty, and kept for a minute
		if (!dataDragon.isReady()) return Promise.resolve(new Map());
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
	 * (every queue and lane value answers "no data" since late 2026). Null when the champion's lanes are unknown.
	 */
	async getAramLane(alias: string): Promise<string | null> {
		const key = dataDragon.getChampionByName(alias)?.key;
		const shares = key ? (await this.getLaneShares()).get(key) : undefined;
		const lane = shares ? aramLane(shares) : null; // aramLane() answers "middle" when it knows nothing
		const line = lane ? `ARAM: using ${lane} data for ${alias}` : `ARAM: no lane known for ${alias}`;
		if (line !== this.lastAramLog) logger.info(line);
		this.lastAramLog = line;
		return lane;
	}

	private lastAramLog = "";

	/**
	 * Picks for a lane when no enemy is known yet (you pick early): the lane's champions ranked by win
	 * rate (at least 5000 games), plus the same personal part as a matchup pick. The tier
	 * list order predicted the next patch (53.9% vs 51.7% for the average champion in every lane).
	 */
	async getBlindPicks(
		lane: string,
		personalBonuses?: Map<string, { bonus: number; comfort: boolean }>,
		tier = "emerald_plus",
	): Promise<PickResult[]> {
		const shares = await this.getLaneShares();
		const all = await this.getLanePicks(lane, tier);
		const offset = laneOffset(all);
		const rows = eligibleBlind(all).filter((r) => isLanePick(r, lane, shares));
		const picks = rows.map((r) => this.scoreCandidate(r.alias, r.name, r.wr - offset, personalBonuses, "tier"));
		if (tier !== DEFAULT_STATS_TIER) {
			// Too few games of a champion in this rank: yours must not vanish for that. No list at all: the usual one
			const listed = new Set(picks.map((p) => p.alias));
			const usual = await this.getBlindPicks(lane, personalBonuses);
			picks.push(...usual.filter((p) => (p.comfort || listed.size === 0) && !listed.has(p.alias)));
		}
		return picks.sort((a, b) => b.score - a.score);
	}

	/**
	 * Public team composition analysis (used by Comp Check).
	 * Keys are DDragon numeric champion keys ("266").
	 */
	analyzeComp(allyKeys: string[]): TeamProfile {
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
	 * Fetch matchup data for a champion on a lane via Lolalytics JSON API.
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

		// "even50": the entries of the versions before 1.6.2 are on another scale
		const key = `${championAlias}:${lane}:${tier}:${patchParts[0]}.${patchParts[1]}:even50`;
		const cached = await this.cache.get(key);

		if (cached) {
			return cached.data;
		}
		const currentPatch = `${patchParts[0]}.${patchParts[1]}`;

		const best = await loadBest(tier === DEFAULT_STATS_TIER ? `matchups:${championAlias}:${lane}` : `matchups:${championAlias}:${lane}:${tier}`, currentPatch, `ep=counter&p=d&c=${championAlias}&lane=${lane}`, (json: LolalyticCounterResponse) => {
			if (!Array.isArray(json?.counters)) return null;
			const data: MatchupData[] = [];
			const offset = scaleOffset(json.stats?.avgWr);
			for (const c of json.counters) {
				if (!c.cid || c.n < 50) continue; // Skip very low sample sizes
				const champ = dataDragon.getChampionByKey(String(c.cid));
				data.push({
					alias: champ ? ChampionStats.toLolalytics(champ.id) : String(c.cid),
					name: champ?.name ?? `Champion ${c.cid}`,
					winRateVs: +(c.vsWr - offset).toFixed(2),
					games: c.n,
					defaultLane: c.defaultLane,
					allWr: c.allWr,
				});
			}
			return data.length > 0 ? { data, games: data.reduce((s, m) => s + m.games, 0) } : null;
		}, tier);
		if (best) {
			logger.info(`${best.data.length} matchups for ${championAlias} ${lane} (${best.from})`);
			await this.cache.set(key, best.data, best.timestamp);
			return best.data;
		}

		// Never the matchups of another lane: they used to stand in silently, and proposed mid bans for a
		// champion picked in the jungle. Older data of this lane, else nothing.
		const old = await this.cache.fallback(key);
		if (old && old.length > 0) return old;
		logger.warn(`No matchup data for ${championAlias} ${lane}`);
		await this.cache.set(key, [], Date.now() - this.CACHE_TTL + 5 * 60 * 1000); // retry in 5 minutes
		return [];
	}

	/**
	 * Check if a champion is viable in a given lane.
	 * Uses the champion's defaultLane from Lolalytics + a table of known flex picks.
	 */
	/**
	 * Convert a Data Dragon champion ID (e.g., "MasterYi") to a Lolalytics alias (e.g., "masteryi").
	 */
	static toLolalytics(ddId: string): string {
		return lolalyticsAlias(ddId);
	}

	/**
	 * Convert a lane from LCU format to Lolalytics format. Null when the position says nothing:
	 * it used to answer "top", and every unknown role silently got top lane advice.
	 */
	static toLolalyticsLane(lcuPosition: string): Lane | null {
		return toLane(lcuPosition);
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
