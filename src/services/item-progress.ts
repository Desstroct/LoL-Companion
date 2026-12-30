/**
 * What an item still costs given what is already in the inventory, and what to buy meanwhile.
 * Pure logic: Data Dragon lookups are passed in.
 */

export interface ItemInfo {
	from: number[];
	/** Price of the last step, once every component is owned */
	combine: number;
	total: number;
	purchasable: boolean;
}

export type ItemInfoOf = (id: number) => ItemInfo | null;

/** The free boots of the Magical Footwear rune build into the same items as Boots. */
const SLIGHTLY_MAGICAL_FOOTWEAR = 2422;
const BOOTS = 1001;

export function countItems(items: { itemID: number; count?: number }[]): Map<number, number> {
	const out = new Map<number, number>();
	for (const i of items) {
		const id = i.itemID === SLIGHTLY_MAGICAL_FOOTWEAR ? BOOTS : i.itemID;
		out.set(id, (out.get(id) ?? 0) + (i.count || 1));
	}
	return out;
}

export interface Progress {
	/** Gold still needed to finish the item */
	remaining: number;
	/** The most valuable missing component payable now, with what it still costs */
	component: { id: number; cost: number } | null;
}

/** Each owned component is used once: two Long Swords in a recipe need two in the inventory. */
export function itemProgress(target: number, owned: Map<number, number>, gold: number, infoOf: ItemInfoOf): Progress {
	const left = new Map(owned);
	const missing: { id: number; cost: number; total: number; purchasable: boolean }[] = [];

	const costOf = (id: number, isTarget: boolean): number => {
		const have = left.get(id) ?? 0;
		if (!isTarget && have > 0) {
			left.set(id, have - 1);
			return 0;
		}
		const info = infoOf(id);
		if (!info) return 0;
		const cost = info.from.length === 0 ? info.total : info.combine + info.from.reduce((s, c) => s + costOf(c, false), 0);
		if (!isTarget) missing.push({ id, cost, total: info.total, purchasable: info.purchasable });
		return cost;
	};

	const remaining = costOf(target, true);
	const best = missing
		.filter((m) => m.purchasable && m.cost > 0 && m.cost <= gold)
		.sort((a, b) => b.total - a.total)[0];
	return { remaining, component: best ? { id: best.id, cost: best.cost } : null };
}
