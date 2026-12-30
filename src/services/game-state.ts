import { toLane } from "./my-lane";
import type { GamePlayer } from "../types/lol";

/**
 * Is the game going well or badly for the local player? Built only from the
 * public scoreboard (kills, deaths, levels, item value), nothing hidden.
 */
export type GameState = "ahead" | "even" | "behind";

export interface Assessment {
	state: GameState;
	/** Signed total (about -9..+9): negative means behind */
	score: number;
}

/** Before this the numbers are noise: one early kill is not a lead. */
const MIN_GAME_SECONDS = 6 * 60;
/** |score| needed to enter "ahead" / "behind". */
const ENTER = 3;
/** |score| a state must fall under to be left. Lower than ENTER on purpose, so a score hovering around the line does not flip the build every poll. */
const LEAVE = 1.5;

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

function itemValue(p: GamePlayer): number {
	return p.items.reduce((sum, i) => sum + (i.price ?? 0) * (i.count || 1), 0);
}

const teamKills = (players: GamePlayer[]): number => players.reduce((s, p) => s + p.scores.kills, 0);

/**
 * Score the game for `me`:
 *   own kills - deaths            clamped to ±3
 *   team kill difference / 3      clamped to ±3
 *   lane item value gap / 600     clamped to ±2   (when a lane opponent exists)
 *   lane level gap                clamped to ±1
 * then apply hysteresis against the previous state.
 */
export function assessGameState(
	me: GamePlayer,
	allPlayers: GamePlayer[],
	gameTimeSec: number,
	previous: GameState = "even",
): Assessment {
	if (gameTimeSec < MIN_GAME_SECONDS) return { state: "even", score: 0 };

	const mine = allPlayers.filter((p) => p.team === me.team);
	const theirs = allPlayers.filter((p) => p.team !== me.team);

	let score = clamp(me.scores.kills - me.scores.deaths, -3, 3);
	score += clamp((teamKills(mine) - teamKills(theirs)) / 3, -3, 3);

	const lane = toLane(me.position); // "NONE" would match the first enemy without a position
	const foe = lane ? theirs.find((p) => toLane(p.position) === lane) : undefined;
	if (foe) {
		score += clamp((itemValue(me) - itemValue(foe)) / 600, -2, 2);
		score += clamp(me.level - foe.level, -1, 1);
	}
	score = Math.round(score * 10) / 10;

	let state: GameState;
	if (previous === "behind") {
		state = score > -LEAVE ? (score >= ENTER ? "ahead" : "even") : "behind";
	} else if (previous === "ahead") {
		state = score < LEAVE ? (score <= -ENTER ? "behind" : "even") : "ahead";
	} else {
		state = score <= -ENTER ? "behind" : score >= ENTER ? "ahead" : "even";
	}
	return { state, score };
}

// ─────────── Build order adaptation ───────────

export interface OrderOptions {
	/** True when the player already has this item (or has built past it) */
	isOwned: (id: number) => boolean;
	/** Item tags from Data Dragon */
	tagsOf: (id: number) => string[];
	isBoots: (id: number) => boolean;
	/** Dominant enemy damage type, to choose between armor and magic resist */
	enemyType?: "ap" | "ad" | null;
}

const OFFENSE_TAGS = [
	"Damage", "SpellDamage", "CriticalStrike", "AttackSpeed", "LifeSteal",
	"SpellVamp", "ArmorPenetration", "MagicPenetration",
];
const DEFENSE_TAGS = ["Armor", "SpellBlock", "Health"];

const hasAny = (tags: string[], wanted: string[]): boolean => wanted.some((t) => tags.includes(t));

/**
 * When the game is going badly, bring a defensive item forward.
 *
 * Deliberately narrow: it only reorders items that are already in the build
 * (never adds one), only when you are behind, only when the next item is
 * pure offense, and it picks the defensive item that answers the enemy's
 * damage type when that is known. Boots are never touched.
 */
export function adaptOrderToState(
	build: number[],
	state: GameState,
	o: OrderOptions,
): { build: number[]; changed: boolean } {
	const unchanged = { build, changed: false };
	if (state !== "behind") return unchanged;

	const remaining = build
		.map((id, index) => ({ id, index }))
		.filter(({ id }) => !o.isOwned(id) && !o.isBoots(id));
	if (remaining.length < 2) return unchanged;

	const next = remaining[0];
	const nextTags = o.tagsOf(next.id);
	const offenseOnly = hasAny(nextTags, OFFENSE_TAGS) && !hasAny(nextTags, DEFENSE_TAGS);
	if (!offenseOnly) return unchanged;

	const defensive = remaining.slice(1).filter(({ id }) => {
		const tags = o.tagsOf(id);
		return tags.includes("Armor") || tags.includes("SpellBlock");
	});
	if (defensive.length === 0) return unchanged;

	const wanted = o.enemyType === "ad" ? "Armor" : o.enemyType === "ap" ? "SpellBlock" : null;
	const pick = (wanted && defensive.find(({ id }) => o.tagsOf(id).includes(wanted))) || defensive[0];

	const out = [...build];
	out.splice(pick.index, 1);
	out.splice(next.index, 0, pick.id);
	return { build: out, changed: true };
}
