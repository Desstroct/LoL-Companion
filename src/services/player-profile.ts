import streamDeck from "@elgato/streamdeck";
import { lcuApi } from "./lcu-api";
import { gameMode } from "./game-mode";
import { dataDragon } from "./data-dragon";
import { DiskCache } from "./disk-cache";
import { DEFAULT_STATS_TIER, statsTier } from "./rank-utils";
import { coachInsights, mergeGames, type CoachInsight, type PlayedGame } from "./insights";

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
	/** One of the player's own champions: Smart Pick ranks them first (see isOwn) */
	comfort: boolean;
}

/** Summoner's Rift queues counted for personal win rates. */
const SR_QUEUES = new Set([400, 420, 430, 440, 490]);

/** Refresh personal data at most every 5 minutes. */
const PROFILE_TTL = 5 * 60 * 1000;

/** Retry delay when the LCU has not loaded the match history yet. */
const EMPTY_HISTORY_RETRY_MS = 30 * 1000;
/** A finished game joins the history within minutes: look more often until it does. */
const GAME_ARRIVAL_MS = 10 * 60 * 1000;

interface MatchEntry {
	gameId: number;
	gameCreation: number;
	gameDuration: number;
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

/** A champion the player really plays: 5 of the recent games, or solid mastery that is still in use. */
function isOwn(d: ChampPersonal): boolean {
	return d.recentGames >= 5 || (d.masteryPoints >= 50_000 && d.recentGames >= 1);
}

/** Per-game matchup record persisted to disk (games never change). */
interface GameRecord {
	win: boolean;
	/** DDragon numeric keys of all enemy champions in that game */
	enemyChampionIds: number[];
}

/** Aggregated personal record against one enemy champion. */
export interface EnemyRecord {
	games: number;
	wins: number;
}

/** Max full-game detail fetches per refresh (LCU is local but be polite). */
const MAX_DETAIL_FETCHES = 10;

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
	private enemyRecords = new Map<string, EnemyRecord>();
	private mains: string[] = [];
	private games: PlayedGame[] = [];
	private puuid = "";
	private tier = DEFAULT_STATS_TIER;
	/** Newest game listed, any queue: tells when the one just finished has arrived */
	private newest = 0;
	private inGame = false;
	private waitingFor: { after: number; until: number } | null = null;
	private fetchedAt = 0;
	private version = 0;
	private refreshPromise: Promise<void> | null = null;
	/** The player's games, kept beyond the ~60 the client lists; one entry per account */
	private playedCache = new DiskCache<PlayedGame[]>("played-games.json", 10 * 365 * 24 * 60 * 60 * 1000, 20);
	/** gameId → matchup record; games are immutable so the TTL is long */
	private gameCache = new DiskCache<GameRecord>("matchup-memory.json", 90 * 24 * 60 * 60 * 1000, 300);

	/**
	 * Get the personal bonus map keyed by DDragon champion key ("266").
	 * Triggers a background refresh when stale; returns current data immediately.
	 */
	getBonusMap(): Map<string, PersonalBonus> {
		this.refreshIfStale();
		return this.bonusByKey;
	}

	/**
	 * Get coaching insights computed from recent match history.
	 * Same staleness/refresh behavior as getBonusMap().
	 */
	getInsights(): CoachInsight[] {
		this.refreshIfStale();
		return this.insights;
	}

	/** Monotonic counter bumped on every successful refresh — use in cache hashes. */
	getVersion(): number {
		return this.version;
	}

	/**
	 * Personal record vs enemy champions (key = DDragon champion key).
	 * "games/wins when this champion was on the enemy team" — built from
	 * disk-cached full game details of recent SR matches.
	 */
	getEnemyRecordMap(): Map<string, EnemyRecord> {
		this.refreshIfStale();
		return this.enemyRecords;
	}

	/** Champions you are most likely to play (DDragon keys): recent games first, then mastery. */
	getMainChampions(count: number): string[] {
		this.refreshIfStale();
		return this.mains.slice(0, count);
	}

	/** Lolalytics tier whose blind picks and bans suit the player's rank (see statsTier). */
	getStatsTier(): string {
		this.refreshIfStale();
		return this.tier;
	}

	/** Your Summoner's Rift games, newest last, and whose they are. */
	getGames(): { puuid: string; games: PlayedGame[] } {
		this.refreshIfStale();
		return { puuid: this.puuid, games: this.games };
	}

	/** The game just finished is not in the list yet. */
	isWaitingForGame(): boolean {
		return this.waitingFor !== null && Date.now() < this.waitingFor.until;
	}

	/** Clear cached data (e.g. on LCU disconnect). */
	invalidate(): void {
		this.bonusByKey = new Map();
		this.insights = [];
		this.mains = [];
		this.games = [];
		this.puuid = "";
		this.tier = DEFAULT_STATS_TIER;
		this.enemyRecords = new Map();
		this.fetchedAt = 0;
	}

	/** Flush the matchup disk cache (call on shutdown). */
	async flushCache(): Promise<void> {
		await Promise.all([this.gameCache.flush(), this.playedCache.flush()]);
	}

	/** Nothing new can appear in the match history while a game is being played. */
	private refreshIfStale(): void {
		const now = Date.now();
		const playing = gameMode.getPhase() === "InProgress";
		if (this.inGame && !playing) this.waitingFor = { after: this.newest, until: now + GAME_ARRIVAL_MS };
		this.inGame = playing;
		if (this.refreshPromise || now - this.fetchedAt <= (this.isWaitingForGame() ? EMPTY_HISTORY_RETRY_MS : PROFILE_TTL)) return;
		if (this.fetchedAt > 0 && playing) return;
		this.refreshPromise = this.refresh()
			.catch((e) => { logger.warn(`Profile refresh failed: ${e}`); })
			.finally(() => { this.refreshPromise = null; });
	}

	private async refresh(): Promise<void> {
		const summoner = await lcuApi.getCurrentSummoner();
		if (!summoner) return;

		const [masteries, matches, ranked] = await Promise.all([
			lcuApi.getChampionMastery(),
			this.fetchRecentMatches(),
			lcuApi.getCurrentRankedStats(),
		]);
		if (ranked) this.setTier(statsTier(ranked.queueMap));
		this.newest = Math.max(0, ...matches.map((m) => m.gameCreation));
		if (this.waitingFor && this.newest > this.waitingFor.after) this.waitingFor = null;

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

		this.mains = [...perChamp.entries()]
			.sort(([, a], [, b]) => b.recentGames - a.recentGames || b.masteryPoints - a.masteryPoints)
			.map(([key]) => key);

		// Compute bonuses
		const map = new Map<string, PersonalBonus>();
		for (const [key, d] of perChamp) {
			map.set(key, this.computeBonus(d));
		}

		// The LCU loads match history lazily after the client starts, so the first
		// refresh can see 0 games. Publishing that empty profile would hold Coach
		// Insights and recent-form scoring blank for the whole 5-minute TTL: keep
		// what we already have (mastery bonuses are valid) and retry shortly.
		if (matches.length === 0) {
			this.bonusByKey = map;
			this.fetchedAt = Date.now() - PROFILE_TTL + EMPTY_HISTORY_RETRY_MS;
			this.version++;
			logger.info(`Match history not loaded yet (${map.size} champions from mastery) — retrying in ${EMPTY_HISTORY_RETRY_MS / 1000}s`);
			return;
		}

		const srMatches = matches.filter((m) => SR_QUEUES.has(m.queueId));

		this.enemyRecords = await this.buildEnemyRecords(srMatches, summoner.puuid);

		this.bonusByKey = map;
		this.insights = await this.buildInsights(srMatches, summoner.puuid);
		this.fetchedAt = Date.now();
		this.version++;
		logger.info(`Profile refreshed: ${map.size} champions, ${this.insights.length} insights, ${this.enemyRecords.size} enemy records (${matches.length} recent matches)`);
	}

	private setTier(tier: string): void {
		if (tier !== this.tier) logger.info(`Blind picks and bans: ${tier} statistics`);
		this.tier = tier;
	}

	/**
	 * Build the personal record vs enemy champions from full game details.
	 * Each game's detail is fetched once ever (disk-cached by gameId);
	 * at most MAX_DETAIL_FETCHES new games are fetched per refresh, so the
	 * memory fills up over a few refreshes without hammering the LCU.
	 */
	private async buildEnemyRecords(matches: MatchEntry[], myPuuid: string): Promise<Map<string, EnemyRecord>> {
		let fetches = 0;
		const records: GameRecord[] = [];

		for (const m of matches) {
			if (!m.gameId) continue;
			const key = String(m.gameId);
			const cached = await this.gameCache.getRaw(key); // games are immutable — ignore TTL
			if (cached) {
				records.push(cached.data);
				continue;
			}
			if (fetches >= MAX_DETAIL_FETCHES) continue;
			fetches++;
			try {
				const rec = await this.fetchGameRecord(m.gameId, myPuuid);
				if (rec) {
					await this.gameCache.set(key, rec);
					records.push(rec);
				}
			} catch (e) {
				logger.debug(`Game detail fetch failed for ${m.gameId}: ${e}`);
			}
		}

		const map = new Map<string, EnemyRecord>();
		for (const r of records) {
			for (const cid of r.enemyChampionIds) {
				const k = String(cid);
				const e = map.get(k) ?? { games: 0, wins: 0 };
				e.games++;
				if (r.win) e.wins++;
				map.set(k, e);
			}
		}
		return map;
	}

	/** Fetch one game's detail and reduce it to a GameRecord. */
	private async fetchGameRecord(gameId: number, myPuuid: string): Promise<GameRecord | null> {
		const game = await lcuApi.get<{
			participants: Array<{ participantId: number; teamId: number; championId: number; stats?: { win?: boolean } }>;
			participantIdentities: Array<{ participantId: number; player?: { puuid?: string } }>;
		}>(`/lol-match-history/v1/games/${gameId}`);
		if (!game?.participants) return null;

		const myIdentity = game.participantIdentities?.find((pi) => pi.player?.puuid === myPuuid);
		if (!myIdentity) return null;
		const meP = game.participants.find((p) => p.participantId === myIdentity.participantId);
		if (!meP) return null;

		const enemyChampionIds = game.participants
			.filter((p) => p.teamId !== meP.teamId)
			.map((p) => p.championId)
			.filter((c) => c > 0);

		return { win: meP.stats?.win === true, enemyChampionIds };
	}

	private async buildInsights(matches: MatchEntry[], puuid: string): Promise<CoachInsight[]> {
		const listed = matches.flatMap((m): PlayedGame[] => {
			const p = m.participants?.[0];
			return p && typeof p.stats?.win === "boolean"
				? [{ id: m.gameId, at: m.gameCreation, duration: m.gameDuration, champion: p.championId, win: p.stats.win }]
				: [];
		});
		const games = mergeGames((await this.playedCache.getRaw(puuid))?.data ?? [], listed);
		await this.playedCache.set(puuid, games);
		this.games = games;
		this.puuid = puuid;
		return coachInsights(games, (id) => dataDragon.getChampionByKey(String(id))?.name ?? `#${id}`);
	}

	/**
	 * Bonus formula (clamped to ±3 WR points):
	 *   - Mastery: +2 (≥100k pts), +1.5 (≥50k), +1 (≥20k), +0.5 (≥5k)
	 *   - Recent WR: (WR − 50) × 0.06, clamped ±1.5, x games / (games + 10): 3 wins in a row prove little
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
			bonus += Math.max(-1.5, Math.min(1.5, (wr - 50) * 0.06)) * (d.recentGames / (d.recentGames + 10));
		}

		bonus = Math.max(-3, Math.min(3, bonus));

		const comfort = isOwn(d);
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
