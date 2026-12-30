/**
 * In which order Smart Pick shows the picks already scored. Pure logic.
 *
 * "Yours" weighs two things: a champion you play is worth more than its statistics say, but not at any
 * price. A champion of yours goes first unless this opponent and the teams make the game one it loses.
 */
import type { PickResult } from "./champion-stats";

/**
 *   yours   - your champions first when the game is winnable with them (default)
 *   mix     - the full score: matchup + team effect + your own results, whoever the champion is
 *   counter - the raw matchup win rate only, as the meta sees it
 */
export type PickMode = "yours" | "mix" | "counter";
export const PICK_MODES: readonly PickMode[] = ["yours", "mix", "counter"];

export interface RankedPick extends PickResult {
	/** Not one of yours, proposed because it scores better */
	isNew?: boolean;
	/** One of yours, but the measured chances are against it here */
	hard?: boolean;
}

/** Under this measured win rate (matchup + teams), the pick starts at a disadvantage. */
const HARD_BELOW = 49;
/** Games against this opponent before the matchup is allowed to demote or to promote a champion. */
const MIN_MATCHUP_GAMES = 1000;
/**
 * Measured points an unfamiliar champion must gain to come before one of yours in a hard game. A judgement:
 * no source says what playing a champion for the first time costs.
 */
const WORTH_LEARNING = 4;

/** Win rate from the matchup and the teams, without anything about the player. */
export const measured = (p: PickResult): number => p.counter + p.synergy;

const known = (p: PickResult): boolean => (p.games ?? 0) >= MIN_MATCHUP_GAMES;
/** `games` is only set against a known opponent: a blind pick is never hard. */
const isHard = (p: PickResult): boolean => known(p) && measured(p) < HARD_BELOW;

/** The mode really applied: without a champion of yours free in this lane, "yours" is the full ranking. */
export function shownMode(picks: PickResult[], mode: PickMode): PickMode {
	return mode === "yours" && !picks.some((p) => p.comfort) ? "mix" : mode;
}

/** Re-rank already computed picks for a mode; no refetch, so switching is instant. */
export function rankPicks(picks: PickResult[], mode: PickMode): RankedPick[] {
	switch (shownMode(picks, mode)) {
		case "counter":
			// Show the matchup win rate itself so the displayed number matches the order
			return picks.filter((p) => !p.noMatchup).map((p) => ({ ...p, score: p.counter, synergy: 0 })).sort((a, b) => b.score - a.score);
		case "yours": {
			const byScore = [...picks].sort((a, b) => b.score - a.score);
			const mine = byScore.filter((p) => p.comfort);
			const good = mine.filter((p) => !isHard(p));
			const hard = mine.filter(isHard).sort((a, b) => measured(b) - measured(a)).map((p) => ({ ...p, hard: true }));
			const order: RankedPick[] = [...good, ...hard];
			const bestScore = Math.max(...order.map((p) => p.score));
			// `games` missing = no opponent known: the lane list already asks for thousands of games
			const other = byScore.find((p) => !p.comfort && (p.games === undefined || known(p)) && !isHard(p));
			if (other && other.score > bestScore) {
				const first = good.length === 0 && measured(other) - measured(hard[0]) >= WORTH_LEARNING;
				// Third at the latest: the dial shows three champions at a time
				order.splice(first ? 0 : Math.min(2, Math.max(1, good.length)), 0, { ...other, isNew: true });
			}
			return order;
		}
		default:
			return picks;
	}
}
