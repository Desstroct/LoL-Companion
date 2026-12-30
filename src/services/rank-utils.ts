/**
 * Shared ranked tier utilities used by LP Tracker and Session Stats.
 */

/** Absolute LP value for each tier base (Iron 0 → Challenger 3000). */
const TIER_BASE_LP: Record<string, number> = {
	IRON: 0, BRONZE: 400, SILVER: 800, GOLD: 1200,
	PLATINUM: 1600, EMERALD: 2000, DIAMOND: 2400,
	MASTER: 2800, GRANDMASTER: 2900, CHALLENGER: 3000,
};

/** Statistics used for a player the rank says nothing special about. */
export const DEFAULT_STATS_TIER = "emerald_plus";
/**
 * Ranks whose own statistics choose better blind picks. Backtest (five best of 16.23, scored on 16.24 in
 * the same rank, five lanes): Iron +1.2 points, Bronze +0.8, Silver +0.6, Gold +0.3, Platinum +0.07 = nothing.
 */
const OWN_STATS_TIERS = new Set(["IRON", "BRONZE", "SILVER", "GOLD"]);

/** Lolalytics tier for this player: solo queue rank, else flex, else the default. */
export function statsTier(queues: Record<string, { tier?: string } | undefined> | undefined): string {
	const rank = [queues?.RANKED_SOLO_5x5?.tier, queues?.RANKED_FLEX_SR?.tier].find((t) => t && t !== "NONE" && t !== "NA");
	return rank && OWN_STATS_TIERS.has(rank) ? rank.toLowerCase() : DEFAULT_STATS_TIER;
}

/** LP offset per division within a tier. */
const DIV_LP: Record<string, number> = { IV: 0, III: 100, II: 200, I: 300 };

/**
 * Convert tier + division + LP to an absolute LP value for accurate delta
 * tracking across tier/division promotions and demotions.
 *
 * Master+ tiers have no divisions — LP adds directly to the tier base.
 */
export function tierToAbsoluteLp(tier: string, div: string, lp: number): number {
	const base = TIER_BASE_LP[tier] ?? 0;
	if (base >= 2800) return base + lp; // Master+ LP adds directly
	return base + (DIV_LP[div] ?? 0) + lp;
}
