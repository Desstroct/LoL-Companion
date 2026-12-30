import { dataDragon } from "./data-dragon";
import { loadBest, lolalyticsAlias, STATS_TTL } from "./lolalytics";
import { DiskCache } from "./disk-cache";
import { numPref } from "./prefs";
import type { LaneShares } from "./draft-scoring";
import type { PickResult } from "./champion-stats";

/** Another player of the draft: champion key and the lane they (most likely) play. */
export interface DraftPlayer {
	key: string;
	lane: string;
}

/** Lane -> champion key -> [effect in win rate points, games]. */
export type EffectTable = Record<string, Record<string, [number, number]>>;

/** Payload rows: [champion key, win rate, d1, d2, pick rate, games]. d2 is what is left once both champions' own strength is removed. */
type RawTable = Record<string, number[][] | undefined>;

const KEEP_MIN_GAMES = 100;
/** Games at which an effect counts for half: small samples are pulled toward zero. */
const SHRINK_GAMES = 1500;
/** Only the best candidates are refined: one request each. */
const REFINED = 12;
/** Under this share a champion's lane is a guess, and the player is left out. */
const MIN_LANE_SHARE = 0.2;

export function parseEffects(raw: RawTable | undefined): EffectTable {
	const out: EffectTable = {};
	for (const [lane, rows] of Object.entries(raw ?? {})) {
		out[lane] = Object.fromEntries(
			(rows ?? []).filter((r) => r[5] >= KEEP_MIN_GAMES).map((r) => [String(r[0]), [r[3], r[5]] as [number, number]]),
		);
	}
	return out;
}

/** build-team carries no total: each game counts once per ally lane. */
const gamesOf = (t: EffectTable): number => Math.max(0, ...Object.values(t).map((rows) => Object.values(rows).reduce((s, [, n]) => s + n, 0)));

export function effectOf(table: EffectTable | null | undefined, who: DraftPlayer): number {
	const e = table?.[who.lane]?.[who.key];
	return e ? (e[0] * e[1]) / (e[1] + SHRINK_GAMES) : 0;
}

/** Lane of each player: the revealed position, else the lane they play the most outside `myLane`. */
export function guessLanes(
	players: { key: string; lane?: string }[],
	myLane: string,
	shares: LaneShares,
): DraftPlayer[] {
	return players.flatMap(({ key, lane }) => {
		if (lane) return lane === myLane ? [] : [{ key, lane }];
		const best = Object.entries(shares.get(key) ?? {})
			.filter(([l, s]) => l !== myLane && s >= MIN_LANE_SHARE)
			.sort((a, b) => b[1] - a[1])[0];
		return best ? [{ key, lane: best[0] }] : [];
	});
}

/** Add the team part to a pick: score = counter + synergy (team) + personal. */
export function withTeam(pick: PickResult, effect: number): PickResult {
	const synergy = +effect.toFixed(2);
	return {
		...pick,
		synergy,
		score: +(pick.counter + synergy + pick.personal).toFixed(2),
		details: pick.details.replace(/^\S+ \S+%/, (m) => `${m} team ${synergy >= 0 ? "+" : ""}${synergy.toFixed(1)}`),
	};
}

/**
 * How each candidate does with your allies and against the enemies of the other lanes, measured.
 *
 * Backtest (2026-12-30, 80 champions, 20000 simulated drafts, chosen on 16.23 and scored on 16.24,
 * assuming effects add up): +1.18 +/- 0.04 points over the lane matchup alone. The former rule
 * (damage balance, tank presence) scored -0.09.
 *
 * Enemy effects MUST be read from the candidate's page. Read from the enemy's page they carry an
 * offset per candidate (sd 1.5 points, more than the effect itself) and the gain vanishes (+0.04).
 * Ally effects do not have that problem, so one request per ally is enough.
 */
class TeamEffects {
	private cache = new DiskCache<EffectTable>("team-effects.json", STATS_TTL, 200);
	private pending = new Map<string, Promise<EffectTable | null>>();

	/** The best candidates re-ranked with their team effect, followed by the others unchanged. */
	async refine(picks: PickResult[], myLane: string, enemies: DraftPlayer[], allies: DraftPlayer[]): Promise<PickResult[]> {
		const weight = numPref("synergyWeight");
		if (weight === 0 || enemies.length + allies.length === 0) return picks;

		const allyTables = await Promise.all(allies.map((a) => this.table("build-team", this.aliasOf(a.key), a.lane)));
		const head = await Promise.all(
			picks.slice(0, REFINED).map(async (p) => {
				const me = { key: dataDragon.getChampionByName(p.name)?.key ?? "", lane: myLane };
				const own = enemies.length > 0 ? await this.table("build-full", p.alias, myLane) : null;
				const sum =
					enemies.reduce((s, e) => s + effectOf(own, e), 0) +
					allyTables.reduce((s, t) => s + effectOf(t, me), 0);
				return withTeam(p, sum * weight);
			}),
		);
		return [...head.sort((a, b) => b.score - a.score), ...picks.slice(REFINED)];
	}

	private aliasOf(key: string): string {
		return lolalyticsAlias(dataDragon.getChampionByKey(key)?.id ?? "");
	}

	private table(ep: "build-full" | "build-team", alias: string, lane: string): Promise<EffectTable | null> {
		if (!alias) return Promise.resolve(null);
		const patch = dataDragon.getVersion().split(".").slice(0, 2).join(".");
		const key = `${ep}:${alias}:${lane}:${patch}`;
		let p = this.pending.get(key);
		if (!p) {
			p = this.load(key, ep, alias, lane, patch).finally(() => this.pending.delete(key));
			this.pending.set(key, p);
		}
		return p;
	}

	private async load(key: string, ep: "build-full" | "build-team", alias: string, lane: string, patch: string): Promise<EffectTable | null> {
		const cached = await this.cache.get(key);
		if (cached) return cached.data;
		const best = await loadBest(`${ep === "build-full" ? "enemies" : "allies"}:${alias}:${lane}`, patch, `ep=${ep}&c=${alias}&lane=${lane}`, (json: { enemy?: RawTable; team?: RawTable; n?: number }) => {
			const data = parseEffects(ep === "build-full" ? json.enemy : json.team);
			return Object.values(data).every((rows) => Object.keys(rows).length === 0) ? null : { data, games: json.n ?? gamesOf(data) };
		});
		if (!best) return this.cache.fallback(key);
		await this.cache.set(key, best.data, best.timestamp);
		return best.data;
	}

	/** Download in advance what refine() needs about a candidate. True when it is available. */
	async preload(ep: "build-full" | "build-team", alias: string, lane: string): Promise<boolean> {
		return (await this.table(ep, alias, lane)) !== null;
	}

	/** Ask for new data on the next use (keys under `prefix`); the old one stays until it arrives. */
	markStale(prefix?: string): Promise<void> {
		return this.cache.markStale(prefix);
	}

	async flushCache(): Promise<void> {
		await this.cache.flush();
	}
}

export const teamEffects = new TeamEffects();
