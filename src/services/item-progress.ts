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

/**
 * Items that build into the same ones as the part they come from, under another id: the free boots of the
 * Magical Footwear rune, and a Seeker's Armguard once used (Shattered Armguard). Without this, a Zhonya's
 * missing 450 gold was announced at 2000, and its first parts were asked for again (seen in a real game).
 */
const STANDS_FOR: Record<number, number> = { 2422: 1001, 2421: 2420 };

export function countItems(items: { itemID: number; count?: number }[]): Map<number, number> {
	const out = new Map<number, number>();
	for (const i of items) {
		const id = STANDS_FOR[i.itemID] ?? i.itemID;
		out.set(id, (out.get(id) ?? 0) + (i.count || 1));
	}
	return out;
}

/** The bot lane quest cannot be over before this, and is over for nearly everyone after that (seconds). */
const QUEST_EARLIEST = 8 * 60;
const QUEST_USUAL = 12 * 60;

/**
 * Once the bot lane quest is over, the boots go to a slot the live game does not report: over a whole real game
 * (patch 16.24) neither bot laner ever had boots in the list, both ended with some. Their absence then proves
 * nothing, so they are no longer advised: rather nothing than boots already bought.
 */
export class QuestBoots {
	private seen = false;

	reset(): void {
		this.seen = false;
	}

	/** True when the boots may be in the quest slot. `visible`: some boots, even basic, are in the inventory. */
	hidden(visible: boolean, gameTime: number): boolean {
		if (visible) this.seen = true;
		else if (gameTime < QUEST_EARLIEST) this.seen = false; // sold, or the purchase undone
		return !visible && (this.seen || gameTime >= QUEST_USUAL);
	}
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

/** Share of an item's price already in the inventory from which the player is clearly building it. */
const STARTED_SHARE = 0.5;

/**
 * Finish what is started: the item of the build whose parts are mostly bought comes first. The plan only
 * knows finished items, so it asked for the first part of another item over a Liandry's 800 gold away.
 * With parts that serve several items (Needlessly Large Rod), the order of the plan decides.
 */
export function startedFirst(build: number[], owned: Map<number, number>, isOwned: (id: number) => boolean, infoOf: ItemInfoOf): number[] {
	const share = (id: number): number => {
		const total = infoOf(id)?.total ?? 0;
		return total > 0 ? 1 - itemProgress(id, owned, 0, infoOf).remaining / total : 0;
	};
	const left = build.filter((id) => !isOwned(id));
	const best = left.reduce<number | null>((b, id) => (share(id) >= STARTED_SHARE && (b === null || share(id) > share(b)) ? id : b), null);
	if (best === null || best === left[0]) return build;
	const out = build.filter((id) => id !== best);
	out.splice(out.indexOf(left[0]), 0, best);
	return out;
}
