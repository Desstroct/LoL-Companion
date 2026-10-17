/**
 * Recent-form analysis for a player, from their LCU match history.
 * Pure functions only (no I/O) so the rules are easy to test.
 */

export interface RecentGame {
	gameCreation: number;
	queueId: number;
	championId: number;
	win: boolean;
}

export interface FormSummary {
	wins: number;
	losses: number;
	/** > 0 = current win streak, < 0 = current loss streak */
	streak: number;
	/** Games on the given champion among the analysed history */
	championGames: number;
}

/** Summoner's Rift queues; ARAM/Arena/TFT results say little about a draft game. */
const SR_QUEUES = new Set([400, 420, 430, 440, 490]);

/** Below this many Summoner's Rift games, a record is noise rather than form. */
const MIN_GAMES = 3;

/**
 * Summarise a player's last `window` Summoner's Rift games, plus how often
 * they played `championId` across all the games provided (0 = ignore).
 * Returns null when there is too little history to say anything.
 */
export function summarizeForm(games: RecentGame[], championId = 0, window = 10): FormSummary | null {
	const sr = games
		.filter((g) => SR_QUEUES.has(g.queueId))
		.sort((a, b) => b.gameCreation - a.gameCreation);
	if (sr.length < MIN_GAMES) return null;

	const recent = sr.slice(0, window);
	const wins = recent.filter((g) => g.win).length;

	let streak = 0;
	for (const g of recent) {
		if (streak === 0) streak = g.win ? 1 : -1;
		else if (g.win === streak > 0) streak += streak > 0 ? 1 : -1;
		else break;
	}

	const championGames = championId > 0 ? sr.filter((g) => g.championId === championId).length : 0;
	return { wins, losses: recent.length - wins, streak, championGames };
}

/**
 * One-line label: "7-3 · W4 · pick 5g". The streak only shows from 2 in a
 * row, and the champion part only when a champion is actually picked.
 */
export function formatForm(f: FormSummary, hasPick: boolean): string {
	const parts = [`${f.wins}-${f.losses}`];
	if (Math.abs(f.streak) >= 2) parts.push(`${f.streak > 0 ? "W" : "L"}${Math.abs(f.streak)}`);
	if (hasPick) parts.push(`pick ${f.championGames}g`);
	return parts.join(" · ");
}

/** A record needs this many games before it is coloured; fewer is just a label. */
const MIN_GAMES_FOR_COLOR = 5;

/** Green on a hot run, red on a cold one, grey otherwise. */
export function formColor(f: FormSummary): string {
	const total = f.wins + f.losses;
	if (total < MIN_GAMES_FOR_COLOR) return "#AAAAAA";
	const ratio = f.wins / total;
	return ratio >= 0.7 ? "#2ECC71" : ratio <= 0.3 ? "#E74C3C" : "#AAAAAA";
}
