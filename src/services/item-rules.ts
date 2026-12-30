/**
 * Facts about items that Data Dragon does not give: which ones the shop never sells together, which
 * ones are not bought at all, and which ones change id once charged. Pure logic.
 */

/**
 * The game allows one item of each group. Measured on the 5 and 6 item builds of 79 champions (16.24):
 * Lord Dominik's + Mortal Reminder seen 239 times for 190,000 expected by chance, Trinity Force +
 * Essence Reaver 0 for 20,000, Sunfire + Hollow Radiance 0 for 7,600.
 */
const ONE_ONLY: number[][] = [
	[3036, 3033, 6694, 3071, 3302], // Lord Dominik's, Mortal Reminder, Serylda's, Black Cleaver, Terminus
	[3135, 3137, 3302, 8010], // Void Staff, Cryptbloom, Terminus, Bloodletter's Curse
	[3078, 3508, 3100, 2510], // Trinity Force, Essence Reaver, Lich Bane, Dusk and Dawn
	[3053, 3156, 6673], // Sterak's Gage, Maw of Malmortius, Immortal Shieldbow
	[3068, 6664], // Sunfire Aegis, Hollow Radiance
	[6631, 6698, 3748, 3074], // Stridebreaker, Profane, Titanic and Ravenous Hydra
];

/** True when owning one of these items forbids the other. */
export function exclusive(a: number, b: number): boolean {
	return a !== b && ONE_ONLY.some((group) => group.includes(a) && group.includes(b));
}

/**
 * The build without the items that an owned item, or an earlier one of the build, forbids. The first
 * `spares` that fit take the free slots: a shorter build would be announced complete too early.
 */
export function withoutExclusive(build: number[], owned: number[], isOwned: (id: number) => boolean, spares: number[] = []): number[] {
	const kept = [...owned];
	const fits = (id: number): boolean => !kept.some((other) => exclusive(id, other));
	const out = build.filter((id) => {
		if (isOwned(id)) return true;
		if (!fits(id)) return false;
		kept.push(id);
		return true;
	});
	for (const id of spares) {
		if (out.length >= build.length) break;
		if (out.includes(id) || isOwned(id) || !fits(id)) continue;
		kept.push(id);
		out.push(id);
	}
	return out;
}

/** A pure AP item in an AD build, or the reverse. Defensive and hybrid items suit both. */
export function wrongStyle(tags: string[], style: "ap" | "ad" | null | undefined): boolean {
	const ap = tags.includes("SpellDamage");
	const ad = tags.includes("Damage");
	return style === "ad" ? ap && !ad : style === "ap" ? ad && !ap : false;
}

/**
 * Never advised as a purchase:
 *  - the finished support items are given by the quest ("Bloodsong, BUY NOW!" was shown to Senna);
 *  - Mejai's is bought in games already being won, which is all its win rate says.
 */
const NOT_ADVISED = new Set(["3869", "3870", "3871", "3876", "3877", "3041"]);

type ItemSets = Record<string, [string, number, number][]>;

/** The item sets without those items: a set that loses one is counted with the shorter sets. */
export function withoutUnadvised(sets: ItemSets): ItemSets {
	const out: ItemSets = {};
	const merged = new Map<string, Map<string, [string, number, number]>>();
	for (const [key, entries] of Object.entries(sets)) {
		const kind = /^(itemSet|itemBootSet)\d$/.exec(key)?.[1];
		if (!kind || !Array.isArray(entries)) {
			out[key] = entries;
			continue;
		}
		for (const [ids, games, wins] of entries) {
			const kept = ids.split("_").filter((id) => !NOT_ADVISED.has(id));
			if (kept.length === 0) continue;
			const size = `${kind}${kept.length}`;
			const rows = merged.get(size) ?? new Map<string, [string, number, number]>();
			merged.set(size, rows);
			const row = rows.get(kept.join("_")) ?? [kept.join("_"), 0, 0];
			row[1] += games;
			row[2] += wins;
			rows.set(row[0], row);
		}
	}
	for (const [size, rows] of merged) out[size] = [...rows.values()].sort((a, b) => b[1] - a[1]);
	return out;
}

/**
 * Boots upgraded by the mid lane quest are boots. Riot's data lacks the tag on Gunmetal Greaves, so their owner
 * was told to buy Berserker's Greaves again.
 */
export function tagUpgradedBoots(items: Record<string, { tags: string[]; from?: string[] }>): void {
	for (const item of Object.values(items)) {
		if (item.from?.length === 1 && items[item.from[0]]?.tags.includes("Boots") && !item.tags.includes("Boots")) item.tags.push("Boots");
	}
}

/** Items that get another id once charged: Muramana, Seraph's Embrace, Fimbulwinter. */
const CHARGED: Record<number, number> = { 3042: 3004, 3040: 3003, 3121: 3119 };

/** The id the shop sells: without it, the owner of Muramana was told to buy Manamune. */
export const boughtAs = (id: number): number => CHARGED[id] ?? id;
