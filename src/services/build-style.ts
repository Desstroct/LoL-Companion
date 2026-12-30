/** AP or AD, from what the player owns or, failing that, their runes. */

export interface BuildStyle {
	style: "ap" | "ad" | null;
	/** Guessed from the runes only: Precision fits an AP Kayle, Resolve fits any tank */
	weak: boolean;
}

/** Cheaper items say nothing: Doran's Blade and Long Sword are bought on AP champions too. */
const MIN_COST = 600;

const SORCERY = 8200, PRECISION = 8000, RESOLVE = 8400;

export function detectBuildStyle(
	items: { itemID: number }[],
	primaryTreeId: number,
	secondaryTreeId: number,
	tagsOf: (id: number) => string[],
	costOf: (id: number) => number,
): BuildStyle {
	let ap = 0, ad = 0;
	for (const { itemID } of items) {
		if (costOf(itemID) < MIN_COST) continue;
		const tags = tagsOf(itemID);
		if (tags.includes("SpellDamage")) ap++;
		if (tags.includes("Damage")) ad++;
	}
	if (ap !== ad) return { style: ap > ad ? "ap" : "ad", weak: false };

	// Domination (or Inspiration) primary: the secondary tree is the tiebreaker
	const tree = [SORCERY, PRECISION, RESOLVE].includes(primaryTreeId) ? primaryTreeId : secondaryTreeId;
	const style = tree === SORCERY ? "ap" : tree === PRECISION || tree === RESOLVE ? "ad" : null;
	return { style, weak: true };
}

/** Share of the champion's games a style needs to be followed: more when it is only a guess. */
export function minStyleShare(weak: boolean): number {
	return weak ? 0.3 : 0.05;
}
