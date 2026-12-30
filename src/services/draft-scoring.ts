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

// ─────────── A scale where 50% is an even game ───────────

/** Average measured on every page of patch 16.24, for an answer that does not give its own. */
const USUAL_AVERAGE = 51.67;

/**
 * Points to take off a Lolalytics win rate. Its emerald_plus champions win 51.67% on average, not 50 (42.9 in Iron): read
 * from both sides, a matchup added up to 103-105%, and the picks against a known opponent, taken from the
 * opponent's page, looked 1.67 points worse than they are.
 */
export function scaleOffset(average: unknown): number {
	const avg = Number(average);
	return (avg >= 40 && avg <= 60 ? avg : USUAL_AVERAGE) - 50;
}

/** Same for a lane tier list, which gives no average: the one of its games. */
export function laneOffset(rows: { wr: number; games: number }[]): number {
	const games = rows.reduce((t, r) => t + r.games, 0);
	return scaleOffset(games > 0 ? rows.reduce((t, r) => t + r.wr * r.games, 0) / games : undefined);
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

const LANES = ["top", "jungle", "middle", "bottom", "support"];
/** A champion can turn up in a lane where the statistics have none of their games. */
const RARE_SHARE = 0.005;

/**
 * Probability that each of these champions (keys, `lane` when the client gives it) plays `lane`, looking at
 * them together: with a jungler and Yasuo visible, Yasuo is more surely the mid than he is alone.
 * Every way to spread them over the lanes counts, weighted by how often each champion is played there.
 */
export function laneOdds(players: { key: string; lane?: string }[], lane: string, shares: LaneShares): number[] {
	const odds = players.map(() => 0);
	let total = 0;
	const place = (i: number, weight: number, taken: string[]): void => {
		if (i === players.length) {
			total += weight;
			const at = taken.indexOf(lane);
			if (at >= 0) odds[at] += weight;
			return;
		}
		const { key, lane: known } = players[i];
		for (const l of LANES) {
			if (taken.includes(l) || (known && known !== l)) continue;
			place(i + 1, weight * (known ? 1 : Math.max(RARE_SHARE, shares.get(key)?.[l] ?? 0)), [...taken, l]);
		}
	};
	place(0, 1, []);
	return total > 0 ? odds.map((o) => o / total) : odds;
}

/** A secondary lane counts from this share of the champion's games... */
const MIN_SECOND_SHARE = 0.25;
/** ...and this pick rate (%) there: below, its win rate is that of a few specialists. */
const MIN_SECOND_PICK_RATE = 1.5;

/**
 * Is this champion a normal pick of the lane? Their most played lane, or a second one really played.
 * No exception for your own champions: the mastery bonus put Malzahar (87% mid, 3% bottom) on top of
 * the list of ADC players. Costs 0.14 point on the next patch (0.8 in the bottom lane, where Hwei or
 * Veigar do win more, but in few hands): a choice for picks anyone recognises.
 * Without lane data, the main lane given with the statistics decides.
 */
export function isLanePick(
	champ: { key: string; pr: number; defaultLane?: string },
	lane: string,
	shares: LaneShares,
): boolean {
	const played = shares.get(champ.key);
	if (!played) return champ.defaultLane === lane;
	const here = played[lane] ?? 0;
	if (here > 0 && Object.values(played).every((s) => s <= here)) return true;
	return here >= MIN_SECOND_SHARE && champ.pr >= MIN_SECOND_PICK_RATE;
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
