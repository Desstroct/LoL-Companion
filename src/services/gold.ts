import type { GameClientAllData } from "../types/lol";

/** "843g", "1.3k". Never rounded up: 1299 is not enough for something that costs 1300. */
export function formatGold(gold: number): string {
	const g = Math.max(0, Math.floor(gold));
	return g >= 1000 ? `${(Math.floor(g / 100) / 10).toFixed(1)}k` : `${g}g`;
}

/** What is still missing: rounded up, for the opposite reason. */
export function formatNeed(gold: number): string {
	return formatGold(gold >= 1000 ? Math.ceil(gold / 100) * 100 : Math.ceil(gold));
}

/**
 * The live game gives the COMBINE cost of an item as its price (Berserker's Greaves: 300, not 1100; seen
 * in a real game, patch 16.24). Replace it by the full price, so that a finished item is not worth less
 * than its components. An item we do not know keeps the price of the game.
 *
 * The boots of bot laners count for nothing: their quest takes them out of the list, so comparing one who
 * finished it with one who did not was off by the price of the boots.
 */
export function withFullPrices(
	data: GameClientAllData,
	totalOf: (itemId: string) => number | undefined,
	isBoots: (itemId: string) => boolean,
): GameClientAllData {
	return {
		...data,
		allPlayers: data.allPlayers.map((p) => ({
			...p,
			items: (p.items ?? []).map((i) => {
				const id = String(i.itemID);
				return { ...i, price: p.position === "BOTTOM" && isBoots(id) ? 0 : totalOf(id) ?? i.price };
			}),
		})),
	};
}
