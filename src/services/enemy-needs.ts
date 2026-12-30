import type { GamePlayer } from "../types/lol";
import { getDamageType } from "./champion-stats";
import { dataDragon } from "./data-dragon";
import { answers, detectNeeds, type DetectedNeed, type EnemyView, type Lookups } from "./situational";

/** Data Dragon lookups for the situational logic. */
export const itemLookups: Lookups = {
	tagsOf: (id) => dataDragon.getItem(String(id))?.tags ?? [],
	descriptionOf: (id) => dataDragon.getItem(String(id))?.description ?? "",
	costOf: (id) => dataDragon.getItemCost(id),
};

function toView(p: GamePlayer): EnemyView {
	const champ = dataDragon.getChampionByName(p.championName);
	const items = p.items.map((i) => i.itemID);
	const tags = items.flatMap((id) => itemLookups.tagsOf(id));
	const ap = tags.filter((t) => t === "SpellDamage").length;
	const ad = tags.filter((t) => t === "Damage").length;
	// What they bought says more than their class (AP Shaco, AD Kai'Sa...)
	const byClass = champ ? getDamageType(champ) : "mixed";
	const damage = ap > ad ? "ap" : ad > ap ? "ad" : byClass === "mixed" ? null : byClass;
	return { name: p.championName, champId: champ?.id ?? "", items, kills: p.scores.kills, deaths: p.scores.deaths, damage };
}

/**
 * What the enemy team calls for right now, for this player (Best Item swaps an item for it, Comp Check names it).
 * Penetration only for the damage the player deals, and none when that is unknown: Comp Check told a Swain to buy
 * armor penetration against four armored enemies. Nothing either for what a finished item already answers.
 */
export function readEnemyNeeds(me: GamePlayer, enemies: GamePlayer[], style?: "ap" | "ad" | null): DetectedNeed[] {
	const mine = toView(me);
	const damage = style ?? mine.damage;
	return detectNeeds(enemies.map(toView), itemLookups).filter(({ need }) => {
		if (need === "armorpen" && damage !== "ad") return false;
		if (need === "magicpen" && damage !== "ap") return false;
		return !mine.items.some((id) => answers(need, id, itemLookups));
	});
}
