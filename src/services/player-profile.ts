import streamDeck from "@elgato/streamdeck";
import { lcuApi } from "./lcu-api";
import { dataDragon } from "./data-dragon";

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
	gameDuration: number;
	queueId: number;
	participants: Array<{
		championId: number;
		stats: { win: boolean };
	}>;
}

/** One coaching insight derived from the player's match history. */
export interface CoachInsight {
	/** Short category label, e.g. "FORM", "BEST CHAMP" */
	label: string;
	/** The insight itself, e.g. "7W 3L last 10" */
	value: string;
	/** Optional secondary line */
	detail: string;
	/** Display color (#hex) */
	color: string;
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
	private insights: CoachInsight[] = [];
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

	/**
	 * Get coaching insights computed from recent match history.
	 * Same staleness/refresh behavior as getBonusMap().
	 */
	getInsights(): CoachInsight[] {
		if (Date.now() - this.fetchedAt > PROFILE_TTL && !this.refreshPromise) {
			this.refreshPromise = this.refresh()
				.catch((e) => { logger.warn(`Profile refresh failed: ${e}`); })
				.finally(() => { this.refreshPromise = null; });
		}
		return this.insights;
	}

	/** Monotonic counter bumped on every successful refresh — use in cache hashes. */
	getVersion(): number {
		return this.version;
	}

	/** Clear cached data (e.g. on LCU disconnect). */
	invalidate(): void {
		this.bonusByKey = new Map();
		this.insights = [];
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
		this.insights = this.computeInsights(matches.filter((m) => SR_QUEUES.has(m.queueId)));
		this.fetchedAt = Date.now();
		this.version++;
		logger.info(`Profile refreshed: ${map.size} champions, ${this.insights.length} insights (${matches.length} recent matches)`);
	}

	/**
	 * Derive coaching insights from recent SR matches.
	 * Each insight is skipped when the sample is too small to mean anything.
	 */
	private computeInsights(matches: MatchEntry[]): CoachInsight[] {
		const GREEN = "#2ECC71", RED = "#E74C3C", YELLOW = "#F1C40F", GRAY = "#AAAAAA";
		const out: CoachInsight[] = [];
		if (matches.length === 0) return out;

		// Chronological (oldest → newest) for sequential analysis
		const chrono = [...matches].sort((a, b) => a.gameCreation - b.gameCreation);
		const wins = chrono.filter((m) => m.participants?.[0]?.stats?.win).length;
		const overallWr = Math.round((wins / chrono.length) * 100);

		// ── 1. Recent form (last 10) ──
		const last10 = chrono.slice(-10);
		if (last10.length >= 5) {
			const w = last10.filter((m) => m.participants?.[0]?.stats?.win).length;
			const l = last10.length - w;
			out.push({
				label: "FORM",
				value: `${w}W ${l}L`,
				detail: `last ${last10.length} · ${overallWr}% overall`,
				color: w > l ? GREEN : w < l ? RED : GRAY,
			});
		}

		// ── 2/3. Best & worst champion (min 3 games) ──
		const perChamp = new Map<number, { g: number; w: number }>();
		for (const m of chrono) {
			const p = m.participants?.[0];
			if (!p) continue;
			const e = perChamp.get(p.championId) ?? { g: 0, w: 0 };
			e.g++;
			if (p.stats?.win) e.w++;
			perChamp.set(p.championId, e);
		}
		const champStats = [...perChamp.entries()]
			.filter(([, e]) => e.g >= 3)
			.map(([cid, e]) => ({ cid, g: e.g, wr: Math.round((e.w / e.g) * 100) }));
		if (champStats.length > 0) {
			const best = champStats.reduce((a, b) => (b.wr > a.wr ? b : a));
			const bestName = dataDragon.getChampionByKey(String(best.cid))?.name ?? `#${best.cid}`;
			out.push({
				label: "BEST CHAMP",
				value: `${bestName} ${best.wr}%`,
				detail: `${best.g} games`,
				color: best.wr >= 55 ? GREEN : GRAY,
			});
			const worst = champStats.reduce((a, b) => (b.wr < a.wr ? b : a));
			if (worst.cid !== best.cid && worst.wr <= 45) {
				const worstName = dataDragon.getChampionByKey(String(worst.cid))?.name ?? `#${worst.cid}`;
				out.push({
					label: "STRUGGLING ON",
					value: `${worstName} ${worst.wr}%`,
					detail: `${worst.g} games — bench it?`,
					color: RED,
				});
			}
		}

		// ── 4. Tilt factor: WR in the game right after a loss ──
		let afterLossG = 0, afterLossW = 0;
		for (let i = 1; i < chrono.length; i++) {
			const prev = chrono[i - 1].participants?.[0]?.stats?.win;
			const cur = chrono[i].participants?.[0]?.stats?.win;
			if (prev === false && cur !== undefined) {
				afterLossG++;
				if (cur) afterLossW++;
			}
		}
		if (afterLossG >= 5) {
			const wrAfterLoss = Math.round((afterLossW / afterLossG) * 100);
			const delta = wrAfterLoss - overallWr;
			out.push({
				label: "AFTER A LOSS",
				value: `${wrAfterLoss}% WR`,
				detail: delta <= -8 ? `${delta}% vs normal — pause after L` : `${delta >= 0 ? "+" : ""}${delta}% vs normal`,
				color: delta <= -8 ? RED : delta >= 5 ? GREEN : GRAY,
			});
		}

		// ── 5. Game length: do you win short or long games? ──
		const short = chrono.filter((m) => m.gameDuration > 0 && m.gameDuration < 28 * 60);
		const long = chrono.filter((m) => m.gameDuration >= 32 * 60);
		if (short.length >= 5 && long.length >= 5) {
			const shortWr = Math.round((short.filter((m) => m.participants?.[0]?.stats?.win).length / short.length) * 100);
			const longWr = Math.round((long.filter((m) => m.participants?.[0]?.stats?.win).length / long.length) * 100);
			const scaler = longWr > shortWr + 8;
			const early = shortWr > longWr + 8;
			out.push({
				label: "GAME LENGTH",
				value: `<28m ${shortWr}% · 32m+ ${longWr}%`,
				detail: scaler ? "You scale — play for late" : early ? "Close games early" : "No strong pattern",
				color: scaler || early ? YELLOW : GRAY,
			});
		}

		// ── 6. Time of day (best 6-hour block, min 5 games) ──
		const blocks: Record<string, { g: number; w: number }> = {};
		const blockLabel = (h: number) => (h < 6 ? "0-6h" : h < 12 ? "6-12h" : h < 18 ? "12-18h" : "18-24h");
		for (const m of chrono) {
			const h = new Date(m.gameCreation).getHours();
			const b = blockLabel(h);
			blocks[b] = blocks[b] ?? { g: 0, w: 0 };
			blocks[b].g++;
			if (m.participants?.[0]?.stats?.win) blocks[b].w++;
		}
		const blockStats = Object.entries(blocks)
			.filter(([, e]) => e.g >= 5)
			.map(([b, e]) => ({ b, g: e.g, wr: Math.round((e.w / e.g) * 100) }));
		if (blockStats.length >= 2) {
			const bestB = blockStats.reduce((a, b) => (b.wr > a.wr ? b : a));
			const worstB = blockStats.reduce((a, b) => (b.wr < a.wr ? b : a));
			if (bestB.wr - worstB.wr >= 10) {
				out.push({
					label: "BEST HOURS",
					value: `${bestB.b} · ${bestB.wr}%`,
					detail: `worst: ${worstB.b} (${worstB.wr}%)`,
					color: GREEN,
				});
			}
		}

		return out;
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
