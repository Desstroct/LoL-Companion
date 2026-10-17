/**
 * Situational items: anti-heal and penetration, from what the enemy team
 * actually owns (their items are public scoreboard data).
 *
 * Deliberately conservative:
 *  - only items from the champion's own item pool are ever suggested, so
 *    nothing foreign to the build appears;
 *  - nothing is suggested when an owned item already answers the need;
 *  - a need needs several enemies behind it, never a single item.
 *
 * Pure logic: Data Dragon lookups are passed in.
 */

export type Need = "antiheal" | "armorpen" | "magicpen";

export interface Lookups {
	tagsOf: (id: number) => string[];
	descriptionOf: (id: number) => string;
}

/** Enemies that must show the signal before it counts. */
const MIN_HEALERS = 2;
const MIN_ARMOR_STACKERS = 3;
const MIN_MR_STACKERS = 3;

/** Short tags for the dial title (about 18 characters of room). */
export const NEED_TAG: Record<Need, string> = {
	antiheal: "vsHEAL",
	armorpen: "vsARMOR",
	magicpen: "vsMR",
};

/**
 * What the enemy team calls for. `enemyItems` has one item list per enemy.
 *   anti-heal: at least 2 enemies with a life steal or spell vamp item
 *   armor pen: at least 3 enemies with an armor item
 *   magic pen: at least 3 enemies with a magic resist item
 */
export function detectNeeds(enemyItems: number[][], tagsOf: (id: number) => string[]): Need[] {
	let healers = 0;
	let armor = 0;
	let mr = 0;
	for (const items of enemyItems) {
		const tags = new Set(items.flatMap((id) => tagsOf(id)));
		if (tags.has("LifeSteal") || tags.has("SpellVamp")) healers++;
		if (tags.has("Armor")) armor++;
		if (tags.has("SpellBlock")) mr++;
	}
	const needs: Need[] = [];
	if (healers >= MIN_HEALERS) needs.push("antiheal");
	if (armor >= MIN_ARMOR_STACKERS) needs.push("armorpen");
	if (mr >= MIN_MR_STACKERS) needs.push("magicpen");
	return needs;
}

/** Does this item answer the need? Anti-heal is read from the description (no tag exists for it). */
export function answers(need: Need, id: number, l: Lookups): boolean {
	if (need === "antiheal") return /grievous wounds/i.test(l.descriptionOf(id));
	const tag = need === "armorpen" ? "ArmorPenetration" : "MagicPenetration";
	return l.tagsOf(id).includes(tag);
}

export interface Suggestion {
	need: Need;
	item: number;
}

/**
 * The item to suggest for the first need that has one, or null.
 * `pool` is the champion's item pool; `popularity` ranks it (games played).
 * `style` keeps armor pen off a mage and magic pen off a marksman.
 */
export function suggest(
	needs: Need[],
	pool: Set<number>,
	popularity: Map<number, number>,
	owned: number[],
	style: "ap" | "ad" | null | undefined,
	l: Lookups,
): Suggestion | null {
	for (const need of needs) {
		if (need === "armorpen" && style === "ap") continue;
		if (need === "magicpen" && style === "ad") continue;

		// An owned item already answers it: nothing to add
		if (owned.some((id) => answers(need, id, l))) continue;

		const best = [...pool]
			.filter((id) => !owned.includes(id) && answers(need, id, l))
			.sort((a, b) => (popularity.get(b) ?? 0) - (popularity.get(a) ?? 0))[0];
		if (best !== undefined) return { need, item: best };
	}
	return null;
}

/**
 * Put the item into a build of the same length:
 *  - already planned: bring it forward to the next slot to buy;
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
