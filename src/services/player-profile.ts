import streamDeck from "@elgato/streamdeck";
import { lcuApi } from "./lcu-api";

const logger = streamDeck.logger.createScope("PlayerProfile");

/**
 * Personal bonus for one champion, derived from the player's own data.
 * Applied on top of the meta counter/synergy score in Smart Pick.
 */
export interface PersonalBonus {
	/** Score adjustment in WR points (clamped to ±3) */
	bonus: number;
	/** Short label for the details line, e.g. "★+1.5" */
	label: string;
	/** True when the player demonstrably knows this champion */
	comfort: boolean;
}

/** Summoner's Rift queues counted for personal win rates. */
const SR_QUEUES = new Set([400, 420, 430, 440, 490]);

/** Refresh personal data at most every 5 minutes. */
const PROFILE_TTL = 5 * 60 * 1000;

interface MatchEntry {
	gameCreation: number;
	queueId: number;
	participants: Array<{
		championId: number;
		stats: { win: boolean };
	}>;
}

interface ChampPersonal {
	masteryPoints: number;
	recentGames: number;
	recentWins: number;
}

/**
 * Aggregates the player's own champion data from the LCU:
 *   - Champion mastery points (top 100 champions)
 *   - Recent Summoner's Rift results (last 60 games)
 *
 * Used by Smart Pick to weight meta suggestions toward champions the
 * player actually knows and performs well on.
 */
export class PlayerProfile {
	private bonusByKey = new Map<string, PersonalBonus>();
	private fetchedAt = 0;
	private version = 0;
	private refreshPromise: Promise<void> | null = null;

	/**
	 * Get the personal bonus map keyed by DDragon champion key ("266").
	 * Triggers a background refresh when stale; returns current data immediately.
	 */
	getBonusMap(): Map<string, PersonalBonus> {
		if (Date.now() - this.fetchedAt > PROFILE_TTL && !this.refreshPromise) {
			this.refreshPromise = this.refresh()
				.catch((e) => { logger.warn(`Profile refresh failed: ${e}`); })
				.finally(() => { this.refreshPromise = null; });
		}
		return this.bonusByKey;
	}

	/** Monotonic counter bumped on every successful refresh — use in cache hashes. */
	getVersion(): number {
		return this.version;
	}

	/** Clear cached data (e.g. on LCU disconnect). */
	invalidate(): void {
		this.bonusByKey = new Map();
		this.fetchedAt = 0;
	}

	private async refresh(): Promise<void> {
		const summoner = await lcuApi.getCurrentSummoner();
		if (!summoner) return;

		const [masteries, matches] = await Promise.all([
			lcuApi.getTopChampionMastery(summoner.summonerId, 100),
			this.fetchRecentMatches(),
		]);

		// Aggregate per champion key
		const perChamp = new Map<string, ChampPersonal>();

		for (const m of masteries) {
			perChamp.set(String(m.championId), {
				masteryPoints: m.championPoints,
				recentGames: 0,
				recentWins: 0,
			});
		}

		for (const match of matches) {
			if (!SR_QUEUES.has(match.queueId)) continue;
			const p = match.participants?.[0];
			if (!p) continue;
			const key = String(p.championId);
			const entry = perChamp.get(key) ?? { masteryPoints: 0, recentGames: 0, recentWins: 0 };
			entry.recentGames++;
			if (p.stats?.win) entry.recentWins++;
			perChamp.set(key, entry);
		}

		// Compute bonuses
		const map = new Map<string, PersonalBonus>();
		for (const [key, d] of perChamp) {
			map.set(key, this.computeBonus(d));
		}

		this.bonusByKey = map;
		this.fetchedAt = Date.now();
		this.version++;
		logger.info(`Profile refreshed: ${map.size} champions (${matches.length} recent matches)`);
	}

	/**
	 * Bonus formula (clamped to ±3 WR points):
	 *   - Mastery: +2 (≥100k pts), +1.5 (≥50k), +1 (≥20k), +0.5 (≥5k)
	 *   - Recent WR (min 3 games): (WR − 50) × 0.06, clamped ±1.5
	 *
	 * Champions absent from the map get UNKNOWN_PENALTY at lookup time —
	 * the player has never touched them, a meta pick they can't pilot
	 * is worth less than its raw win rate suggests.
	 */
	private computeBonus(d: ChampPersonal): PersonalBonus {
		let bonus = 0;

		if (d.masteryPoints >= 100_000) bonus += 2;
		else if (d.masteryPoints >= 50_000) bonus += 1.5;
		else if (d.masteryPoints >= 20_000) bonus += 1;
		else if (d.masteryPoints >= 5_000) bonus += 0.5;

		if (d.recentGames >= 3) {
			const wr = (d.recentWins / d.recentGames) * 100;
			bonus += Math.max(-1.5, Math.min(1.5, (wr - 50) * 0.06));
		}

		bonus = Math.max(-3, Math.min(3, bonus));

		const comfort = d.masteryPoints >= 20_000 || d.recentGames >= 3;
		const sign = bonus >= 0 ? "+" : "";
		return {
			bonus: +bonus.toFixed(1),
			label: `you ${sign}${bonus.toFixed(1)}`,
			comfort,
		};
	}

	private async fetchRecentMatches(): Promise<MatchEntry[]> {
		const data = await lcuApi.get<{ games: { games: MatchEntry[] } }>(
			"/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=60",
		);
		return data?.games?.games ?? [];
	}
}

/** Penalty for champions the player has zero mastery/history on. */
export const UNKNOWN_CHAMPION_PENALTY = -1;

export const playerProfile = new PlayerProfile();
