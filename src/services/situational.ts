/**
 * What the enemy team calls for, and which item of the champion's own pool answers it.
 * Everything comes from the public scoreboard (champions, items, kills, deaths).
 *
 * Deliberately conservative:
 *  - only items really played on the champion are suggested (see MIN_POOL_SHARE);
 *  - nothing is suggested when an owned item already answers the need;
 *  - starters, boots and components never count as a signal: a Doran's Blade has the
 *    LifeSteal tag, and used to raise the anti-heal alert in the first two minutes.
 *
 * Pure logic: Data Dragon lookups are passed in.
 */

import { exclusive, wrongStyle } from "./item-rules";

export type Need = "antiheal" | "armor" | "mr" | "armorpen" | "magicpen";

export interface Lookups {
	tagsOf: (id: number) => string[];
	descriptionOf: (id: number) => string;
	costOf: (id: number) => number;
}

export interface EnemyView {
	/** Display name */
	name: string;
	/** Data Dragon id ("DrMundo") */
	champId: string;
	items: number[];
	kills: number;
	deaths: number;
	/** Main damage type, null when unknown or mixed */
	damage: "ap" | "ad" | null;
}

export interface DetectedNeed {
	need: Need;
	/** The enemies behind it, main one first */
	who: string[];
}

/** From this price an item is a finished one (not a starter, a component or boots). */
export const COMPLETED_COST = 2000;
/** Healing points needed: one per healing champion or finished healing item, one more when fed. */
const MIN_HEAL_POINTS = 2;
const MIN_ARMOR_STACKERS = 3;
const MIN_MR_STACKERS = 3;
/** Kills minus deaths from which one enemy is a threat of their own. */
const THREAT_LEAD = 4;
/** Lead that makes a healing champion count double. */
const FED_HEALER_LEAD = 3;
/** An item must reach this share of the games of the champion's most played item. */
const MIN_POOL_SHARE = 0.01;

/** Finished items an AD build has before a defensive one is brought forward. */
const MIN_CORE_ITEMS = 2;

/** Champions whose kit heals enough to matter. Soraka's whole kit is healing: she is enough alone. */
const HEALING_CHAMPIONS: Record<string, number> = {
	Soraka: 2,
	Aatrox: 1, Briar: 1, DrMundo: 1, Fiddlesticks: 1, Illaoi: 1, Nami: 1, Olaf: 1, Sona: 1,
	Swain: 1, Sylas: 1, Trundle: 1, Vladimir: 1, Warwick: 1, Yuumi: 1,
};

/** Short tags for the dial title (about 18 characters of room). */
export const NEED_TAG: Record<Need, string> = {
	antiheal: "vsHEAL",
	armor: "ARMOR",
	mr: "MR",
	armorpen: "vsARMOR",
	magicpen: "vsMR",
};

const ADVICE: Record<Need, string> = {
	antiheal: "Anti-heal",
	armor: "Armor",
	mr: "MR",
	armorpen: "Armor pen",
	magicpen: "Magic pen",
};

/** "Anti-heal: Soraka, Aatrox", keeping only the names that fit. */
export function needAdvice({ need, who }: DetectedNeed, max = 22): string {
	let text = ADVICE[need];
	for (const [i, name] of who.entries()) {
		const next = `${text}${i === 0 ? ": " : ", "}${name}`;
		if (next.length > max) break;
		text = next;
	}
	return text;
}

/**
 * What the enemy team calls for, most urgent first:
 *   anti-heal: healing champions and finished healing items (2 points)
 *   armor / mr: one enemy far ahead (kills - deaths >= 4), by their damage type
 *   armor pen / magic pen: at least 3 enemies with a finished armor / magic resist item
 */
export function detectNeeds(enemies: EnemyView[], l: Lookups): DetectedNeed[] {
	const healers: { name: string; points: number }[] = [];
	const armor: string[] = [];
	const mr: string[] = [];
	for (const e of enemies) {
		const tags = new Set(e.items.filter((id) => l.costOf(id) >= COMPLETED_COST).flatMap((id) => l.tagsOf(id)));
		let points = HEALING_CHAMPIONS[e.champId] ?? 0;
		if (points > 0 && e.kills - e.deaths >= FED_HEALER_LEAD) points++;
		if (tags.has("LifeSteal") || tags.has("SpellVamp")) points++;
		if (points > 0) healers.push({ name: e.name, points });
		if (tags.has("Armor")) armor.push(e.name);
		if (tags.has("SpellBlock")) mr.push(e.name);
	}

	const needs: DetectedNeed[] = [];
	if (healers.reduce((s, h) => s + h.points, 0) >= MIN_HEAL_POINTS) {
		needs.push({ need: "antiheal", who: healers.sort((a, b) => b.points - a.points).map((h) => h.name) });
	}
	const threat = [...enemies].sort((a, b) => b.kills - b.deaths - (a.kills - a.deaths))[0];
	if (threat?.damage && threat.kills - threat.deaths >= THREAT_LEAD) {
		needs.push({ need: threat.damage === "ad" ? "armor" : "mr", who: [threat.name] });
	}
	if (armor.length >= MIN_ARMOR_STACKERS) needs.push({ need: "armorpen", who: armor });
	if (mr.length >= MIN_MR_STACKERS) needs.push({ need: "magicpen", who: mr });
	return needs;
}

/**
 * Does this item answer the need? Read from the description where the tags mislead:
 *  - anti-heal has no tag, and is worded "Grievous Wounds" or just "40% Wounds" (Thornmail, Chempunk);
 *  - the penetration tags also cover lethality and flat penetration, which do little against
 *    stacked resistances: only a percentage or a reduction counts.
 */
export function answers(need: Need, id: number, l: Lookups): boolean {
	if (need === "armor" || need === "mr") {
		return l.costOf(id) >= COMPLETED_COST && l.tagsOf(id).includes(need === "armor" ? "Armor" : "SpellBlock");
	}
	const text = l.descriptionOf(id).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
	if (need === "antiheal") return /\bwounds\b/i.test(text);
	return need === "armorpen"
		? /\d+% Armor Penetration|reduces (?:the target's|their) Armor/i.test(text)
		: /\d+% (?:Armor Penetration and )?Magic Penetration|reduces (?:the target's|their) Magic Resist/i.test(text);
}

export interface Suggestion extends DetectedNeed {
	item: number;
}

/**
 * The item to suggest for the first need that has one, or null.
 * `popularity` is the champion's item pool with the games played with each item.
 * `style` keeps armor pen off a mage and magic pen off a marksman, and Zhonya's off AD Shaco.
 */
export function suggest(
	needs: DetectedNeed[],
	popularity: Map<number, number>,
	owned: number[],
	style: "ap" | "ad" | null | undefined,
	l: Lookups,
): Suggestion | null {
	const floor = Math.max(0, ...popularity.values()) * MIN_POOL_SHARE;
	for (const detected of needs) {
		const { need } = detected;
		if (need === "armorpen" && style === "ap") continue;
		if (need === "magicpen" && style === "ad") continue;
		// A marksman or an AD assassin without damage yet gains nothing from an early Guardian Angel
		const finished = owned.filter((id) => l.costOf(id) >= COMPLETED_COST).length;
		if ((need === "armor" || need === "mr") && style === "ad" && finished < MIN_CORE_ITEMS) continue;

		// An owned item already answers it: nothing to add
		if (owned.some((id) => answers(need, id, l))) continue;

		const best = [...popularity]
			.filter(([id, games]) => games >= floor && !owned.includes(id) && answers(need, id, l) && !wrongStyle(l.tagsOf(id), style) && !owned.some((o) => exclusive(o, id)))
			.sort((a, b) => b[1] - a[1])[0];
		if (best) return { ...detected, item: best[0] };
	}
	return null;
}

/**
 * Put the item into a build of the same length:
 *  - already planned: bring it forward to the next slot to buy;
 *  - an item that cannot be owned with it is planned: it takes that place;
 *  - otherwise: it takes the place of the last item still to buy, as a player
 *    would swap their final slot. Needs at least 2 items left to buy so the
 *    next purchase is never the one replaced.
 * Boots are never touched. Returns null when nothing can be done.
 */
export function placeItem(
	build: number[],
	item: number,
	isOwned: (id: number) => boolean,
	isBoots: (id: number) => boolean,
): number[] | null {
	const remaining = build.map((id, index) => ({ id, index })).filter(({ id }) => !isOwned(id) && !isBoots(id));
	if (remaining.length === 0) return null;

	const out = [...build];
	// The shop sells only one of them: take the place of the planned one
	const rival = remaining.find(({ id }) => exclusive(id, item));
	if (rival && !out.includes(item)) {
		out[rival.index] = item;
		return out;
	}
	const at = out.indexOf(item);
	if (at >= 0) {
		const first = remaining[0].index;
		if (at === first) return null; // already next
		out.splice(at, 1);
		out.splice(first, 0, item);
		return out;
	}
	if (remaining.length < 2) return null;
	out[remaining[remaining.length - 1].index] = item;
	return out;
}
