/**
 * What a player's own games really show. Pure logic.
 *
 * The first version compared groups of 3 to 5 games and showed the best and the worst of them: a player
 * winning on coin flips was told to bench a champion 93% of the time. Here a pattern is a difference
 * between two groups of at least 15 games that chance explains less than 5% of the time, all the
 * comparisons made together. Otherwise it says that nothing is clear.
 */
import type { GameflowPhase } from "../types/lol";


export interface PlayedGame {
	id: number;
	/** Start, epoch ms */
	at: number;
	/** Seconds */
	duration: number;
	/** Data Dragon numeric key */
	champion: number;
	win: boolean;
}

/** One coaching insight derived from the player's match history. */
export interface CoachInsight {
	/** Short category label, e.g. "FORM", "STRONG ON" */
	label: string;
	/** The insight itself, e.g. "7W 3L" */
	value: string;
	/** Optional secondary line */
	detail: string;
	/** Display color (#hex) */
	color: string;
	/** The same in three short lines, for a key */
	key: { head: string; main: string; sub: string };
}

/** Games needed on each side of a comparison. */
export const MIN_GROUP = 15;
const MAX_FALSE_CLAIMS = 0.05;
/** A loss still weighs on the next game when it starts within this time. */
const SAME_SESSION_MS = 3 * 3600_000;
const SHORT_GAME = 28 * 60;
const LONG_GAME = 32 * 60;
/** Under this duration a game is a remake. */
const REMAKE = 5 * 60;

const GREEN = "#2ECC71", RED = "#E74C3C", YELLOW = "#F1C40F", GRAY = "#AAAAAA";

interface Record { games: number; wins: number }

const logFactorials: number[] = [0];
function logChoose(n: number, k: number): number {
	for (let i = logFactorials.length; i <= n; i++) logFactorials[i] = logFactorials[i - 1] + Math.log(i);
	return logFactorials[n] - logFactorials[k] - logFactorials[n - k];
}

/** Probability that chance alone separates two win rates at least this much (Fisher's exact test, two-sided). */
export function chanceOf(a: Record, b: Record): number {
	const games = a.games + b.games;
	const wins = a.wins + b.wins;
	const at = (k: number): number => Math.exp(logChoose(a.games, k) + logChoose(b.games, wins - k) - logChoose(games, wins));
	const seen = at(a.wins);
	let p = 0;
	for (let k = Math.max(0, wins - b.games); k <= Math.min(a.games, wins); k++) {
		const pk = at(k);
		if (pk <= seen * (1 + 1e-9)) p += pk;
	}
	return Math.min(1, p);
}

/** Lost far more often than an even matchup explains (under 1%): from 0-7, 1-9, 2-12... */
export function clearlyLosing({ games, wins }: Record): boolean {
	let p = 0;
	for (let k = 0; k <= wins; k++) p += Math.exp(logChoose(games, k) - games * Math.LN2);
	return games > 0 && p < 0.01;
}

const count = (games: PlayedGame[]): Record => ({ games: games.length, wins: games.filter((g) => g.win).length });
const rate = (r: Record): string => `${Math.round((r.wins / r.games) * 100)}%`;

/** Insights to show, facts first. Never empty from one game on. */
export function coachInsights(played: PlayedGame[], nameOf: (champion: number) => string): CoachInsight[] {
	const games = played.filter((g) => g.duration >= REMAKE).sort((a, b) => a.at - b.at);
	if (games.length === 0) return [];
	const out: CoachInsight[] = [];

	// ── Facts: neutral colours, no conclusion ──
	const last = count(games.slice(-10));
	out.push({ label: "FORM", value: `${last.wins}W ${last.games - last.wins}L`, detail: `last ${last.games} · ${rate(count(games))} over ${games.length}`, key: { head: "FORM", main: `${last.wins}W ${last.games - last.wins}L`, sub: `last ${last.games}` }, color: GRAY });

	const byChampion = new Map<number, PlayedGame[]>();
	for (const g of games) byChampion.set(g.champion, [...(byChampion.get(g.champion) ?? []), g]);
	const [main, onMain] = [...byChampion].sort((a, b) => b[1].length - a[1].length)[0];
	out.push({ label: "MOST PLAYED", value: `${nameOf(main)} ${count(onMain).wins}W ${onMain.length - count(onMain).wins}L`, detail: `${onMain.length} of ${games.length} games`, key: { head: "MOST USED", main: nameOf(main), sub: `${count(onMain).wins}W ${onMain.length - count(onMain).wins}L` }, color: GRAY });

	// ── Comparisons ──
	const tests: { a: Record; b: Record; tell: (better: boolean) => CoachInsight }[] = [];
	const compare = (a: PlayedGame[], b: PlayedGame[], tell: (x: Record, y: Record, better: boolean) => CoachInsight): void => {
		if (a.length < MIN_GROUP || b.length < MIN_GROUP) return;
		const [x, y] = [count(a), count(b)];
		tests.push({ a: x, b: y, tell: (better) => tell(x, y, better) });
	};

	for (const [champion, mine] of byChampion) {
		compare(mine, games.filter((g) => g.champion !== champion), (x, y, better) => ({
			label: better ? "STRONG ON" : "WEAKER ON",
			value: `${nameOf(champion)} ${rate(x)}`,
			detail: `${x.games} games · others ${rate(y)}`,
			key: { head: better ? "STRONG ON" : "WEAKER ON", main: nameOf(champion), sub: `${rate(x)} · ${x.games}g` },
			color: better ? GREEN : RED,
		}));
	}

	const next = games.slice(1).map((g, i) => ({ g, before: games[i] })).filter(({ g, before }) => g.at - (before.at + before.duration * 1000) < SAME_SESSION_MS);
	compare(next.filter((n) => !n.before.win).map((n) => n.g), next.filter((n) => n.before.win).map((n) => n.g), (x, y, better) => ({
		label: "AFTER A LOSS",
		value: `${rate(x)} WR`,
		detail: better ? `after a win ${rate(y)}` : `after a win ${rate(y)} · pause`,
		key: { head: "AFTER LOSS", main: rate(x), sub: `else ${rate(y)}` },
		color: better ? GREEN : RED,
	}));

	compare(games.filter((g) => g.duration < SHORT_GAME), games.filter((g) => g.duration >= LONG_GAME), (x, y, better) => ({
		label: "GAME LENGTH",
		value: `<28m ${rate(x)} · 32m+ ${rate(y)}`,
		detail: better ? "Your short games go better" : "Your long games go better",
		key: { head: "BETTER IN", main: better ? "SHORT" : "LONG", sub: `${rate(better ? x : y)} vs ${rate(better ? y : x)}` },
		color: YELLOW,
	}));

	// The more comparisons, the more likely one stands out by luck: the bar rises with their number
	const clear = tests
		.map((t) => ({ ...t, chance: chanceOf(t.a, t.b) }))
		.filter((t) => t.chance < MAX_FALSE_CLAIMS / tests.length)
		.sort((a, b) => a.chance - b.chance);
	for (const t of clear) out.push(t.tell(t.a.wins / t.a.games > t.b.wins / t.b.games));

	if (clear.length === 0) {
		out.push({
			label: "PATTERNS",
			value: tests.length > 0 ? "None clear" : "Too early",
			detail: tests.length > 0 ? `${games.length} games checked` : `${games.length} games so far`,
			key: { head: "PATTERNS", main: tests.length > 0 ? "None clear" : "Too early", sub: `${games.length} games` },
			color: GRAY,
		});
	}
	return out;
}

/** Losses in a row up to now, all in one sitting: 0 once a game is won or three hours have passed. */
export function lossesInARow(played: PlayedGame[], now: number): number {
	const games = played.filter((g) => g.duration >= REMAKE).sort((a, b) => b.at - a.at);
	let until = now;
	let losses = 0;
	for (const g of games) {
		if (g.win || until - (g.at + g.duration * 1000) >= SAME_SESSION_MS) break;
		losses++;
		until = g.at;
	}
	return losses;
}

/** Moments when "take a break" cannot be read as "leave this draft". */
export const FREE_PHASES: ReadonlySet<GameflowPhase> = new Set<GameflowPhase>(["None", "Lobby", "Matchmaking", "WaitingForStats", "PreEndOfGame", "EndOfGame"]);

/** A fact and what to do with it. Says nothing about the chances of the next game: they are not measured. */
export const brake = (losses: number): CoachInsight => ({
	label: "TAKE A BREAK",
	value: `${losses} losses in a row`,
	detail: "Or play a normal game",
	key: { head: "TAKE A", main: "BREAK", sub: `${losses} losses` },
	color: "#FF9F2E",
});

/** Add the games the client lists to those already kept, newest last. The client only lists about 60. */
export function mergeGames(kept: PlayedGame[], listed: PlayedGame[], max = 300): PlayedGame[] {
	const byId = new Map([...kept, ...listed].map((g) => [g.id, g]));
	return [...byId.values()].sort((a, b) => a.at - b.at).slice(-max);
}
