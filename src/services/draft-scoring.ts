/**
 * Draft scoring helpers: who to ban, and what to pick before the enemy lane
 * is known. Pure logic, no I/O.
 *
 * Both rest on backtests (rank on patch 16.19 data, measure patch 16.20):
 *
 *  - Bans: ranking threats by lowest win rate picks champions that appear in
 *    ~0.1% of games (Darius: Vel'Koz, Zilean, Azir). Ranking by expected
 *    impact (how often the threat is your opponent x how much it hurts) gains
 *    0.295 win rate points per game against 0.039 (+0.256 +/- 0.018).
 *
 *  - Blind picks: the lane tier list ordered by win rate (with at least 5000
 *    games) predicts the next patch, 53.9% against 51.7% for the average
 *    champion, in each of the five lanes; "most played" predicts nothing.
 */

export interface MatchupLike {
	alias: string;
	name: string;
	/** Win rate of the reference champion against this opponent (%) */
	winRateVs: number;
	/** Games in that matchup */
	games: number;
}

export interface BanThreat extends MatchupLike {
	/** Share of the reference champion's games played against this opponent (%) */
	share: number;
	/** How much worse the matchup is than the champion's average one (points) */
	harm: number;
	/** Win rate points per game gained by banning it: share x harm */
	impact: number;
}

/**
 * Rank opponents by the win rate banning them would give back per game.
 * The matchup list is the opponent distribution: `games` is how often each
 * one is faced, and the baseline is the champion's average over all of them.
 * Opponents that are not worse than average are never returned.
 */
export function rankBanThreats<T extends MatchupLike>(matchups: T[]): (T & BanThreat)[] {
	const total = matchups.reduce((t, m) => t + m.games, 0);
	if (total <= 0) return [];
	const base = matchups.reduce((t, m) => t + (m.games / total) * m.winRateVs, 0);

	return matchups
		.map((m) => {
			const frac = m.games / total;
			const harm = base - m.winRateVs;
			return { ...m, share: +(frac * 100).toFixed(2), harm: +harm.toFixed(2), impact: frac * harm };
		})
		.filter((t) => t.impact > 0)
		.sort((a, b) => b.impact - a.impact);
}

// ─────────── Blind picks (lane tier list) ───────────

export interface LanePick {
	alias: string;
	name: string;
	/** DDragon numeric champion key */
	key: string;
	/** Win rate in this lane (%) */
	wr: number;
	/** Pick rate (%) */
	pr: number;
	games: number;
	/** Lane this champion is mostly played in (Lolalytics), to drop off-role picks */
	defaultLane?: string;
}

/** Below this many games a tier-list win rate is not trusted (best backtest floor). */
export const BLIND_MIN_GAMES = 5000;

interface TierResponse {
	tier?: Record<string, { lane?: Record<string, { cid?: Record<string, { wr?: number | string; pr?: number | string; games?: number | string; defaultLane?: string }> }> }>;
}

/**
 * Flatten the `ep=tier` payload of one lane into rows. `resolve` turns a
 * numeric key into a name and alias (Data Dragon); unknown keys are dropped.
 */
export function parseLaneTier(
	json: TierResponse,
	lane: string,
	resolve: (key: string) => { alias: string; name: string } | null,
): LanePick[] {
	const out: LanePick[] = [];
	for (const bucket of Object.values(json.tier ?? {})) {
		for (const [key, v] of Object.entries(bucket?.lane?.[lane]?.cid ?? {})) {
			const who = resolve(key);
			const wr = Number(v.wr);
			const games = Number(v.games);
			if (!who || !Number.isFinite(wr) || !Number.isFinite(games)) continue;
			out.push({ ...who, key, wr, pr: Number(v.pr) || 0, games, defaultLane: v.defaultLane });
		}
	}
	return out;
}

/** The rows a blind pick may use: enough games for the win rate to mean something. */
export function eligibleBlind(rows: LanePick[]): LanePick[] {
	return rows.filter((r) => r.games >= BLIND_MIN_GAMES);
}

// ─────────── Where a champion is played ───────────

/** Champion key -> lane -> share of the champion's games (0-1). */
export type LaneShares = Map<string, Record<string, number>>;

export function laneShares(byLane: Record<string, LanePick[]>): LaneShares {
	const out: LaneShares = new Map();
	for (const [lane, rows] of Object.entries(byLane)) {
		for (const r of rows) out.set(r.key, { ...out.get(r.key), [lane]: r.games });
	}
	for (const [key, games] of out) {
		const total = Object.values(games).reduce((a, b) => a + b, 0);
		out.set(key, Object.fromEntries(Object.entries(games).map(([lane, g]) => [lane, total > 0 ? g / total : 0])));
	}
	return out;
}

/** Under this share of their games in the lane, a champion's win rate there is that of a few specialists. */
const MIN_PLAYED_SHARE = 0.2;

/**
 * Keep the picks really played in the lane, plus your own comfort picks. Without this, Syndra,
 * Annie and Aurelion Sol topped the top lane list.
 */
export function playedInLane<T extends { comfort?: boolean }>(
	picks: T[],
	lane: string,
	shares: LaneShares,
	keyOf: (pick: T) => string | undefined,
): T[] {
	if (shares.size === 0) return picks;
	return picks.filter((p) => p.comfort || (shares.get(keyOf(p) ?? "")?.[lane] ?? 0) >= MIN_PLAYED_SHARE);
}

/** Share of games under which a solo lane does not represent the champion. */
const ARAM_MIN_SHARE = 0.1;

/**
 * The lane whose build suits ARAM best: a solo or bottom lane when the champion has one
 * (support and jungle builds are tied to their gold and their quest item), else their main lane.
 */
export function aramLane(shares: Record<string, number> | undefined): string {
	const ranked = Object.entries(shares ?? {}).sort((a, b) => b[1] - a[1]);
	const lane = ranked.find(([l, s]) => l !== "support" && l !== "jungle" && s >= ARAM_MIN_SHARE);
	return (lane ?? ranked[0])?.[0] ?? "middle";
}
