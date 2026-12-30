/**
 * Is the data fit to be followed in a game? Pure rules on what the services returned: a source that
 * answers with nothing, or with nonsense, must not count as working.
 */

export type Level = "ok" | "warn" | "error";

export interface Check {
	name: string;
	level: Level;
	text: string;
}

export type Outcome = "patch" | "30d" | "failed" | undefined;

/** "16.24.1" and "16.24.8469498+branch..." -> "16.24" */
export function patchOf(version: string | null | undefined): string | null {
	return /^(\d+\.\d+)\./.exec(version ?? "")?.[1] ?? null;
}

const newer = (a: string, b: string): boolean => {
	const [a1, a2] = a.split(".").map(Number), [b1, b2] = b.split(".").map(Number);
	return a1 !== b1 ? a1 > b1 : a2 > b2;
};

/**
 * @param latest newest version Riot publishes (null: no answer)
 * @param loaded version the plugin works with
 * @param game patch seen by Community Dragon (null: no answer, which alone is not a problem)
 */
export function checkPatch(latest: string | null, loaded: string, counts: { champions: number; items: number }, game: string | null): Check {
	const name = "Game data";
	if (counts.champions < 150 || counts.items < 200) return { name, level: "error", text: "Not loaded" };
	if (!latest) return { name, level: "warn", text: "Riot not answering" };
	const have = patchOf(loaded);
	if (latest !== loaded || !have) return { name, level: "error", text: `Stuck on ${have ?? loaded}` };
	if (game && newer(game, have)) return { name, level: "warn", text: `${game} not published yet` };
	return { name, level: "ok", text: `Patch ${have}` };
}

/** One kind of statistics: how the last download went, and whether its content makes sense. */
export function checkStats(name: string, outcome: Outcome, valid: boolean): Check {
	if (outcome === "failed" || outcome === undefined) return { name, level: "error", text: valid ? "Down, old data kept" : "Down, no data" };
	if (!valid) return { name, level: "error", text: "Bad content" };
	return outcome === "30d" ? { name, level: "warn", text: "Last 30 days" } : { name, level: "ok", text: "Current patch" };
}

/** Matchups of a popular champion: enough of them, and an average win rate a real champion can have. */
export function validMatchups(rows: { winRateVs: number; games: number }[]): boolean {
	const games = rows.reduce((s, r) => s + r.games, 0);
	const wr = rows.reduce((s, r) => s + r.winRateVs * r.games, 0) / games;
	return rows.length >= 10 && wr > 40 && wr < 60;
}

export function validBuild(
	build: { fullBuild: number[]; startingItems: number[]; boots?: Record<string, number>; thin?: boolean } | null,
	isBoots: (id: number) => boolean,
	exists: (id: number) => boolean,
): boolean {
	if (!build || build.thin) return false;
	const ids = build.fullBuild;
	return ids.length === 6 && new Set(ids).size === 6 && [...ids, ...build.startingItems].every(exists)
		&& ids.filter(isBoots).length === 1 && build.startingItems.length > 0 && Object.keys(build.boots ?? {}).length > 0;
}

export function validRunes(pages: { selectedPerkIds: number[]; winRate: number; thin?: boolean }[]): boolean {
	return pages.length > 0 && pages.every((p) => p.selectedPerkIds.length === 9 && p.selectedPerkIds.every((id) => id > 0) && p.winRate > 40 && p.winRate < 65 && !p.thin);
}

export function worst(checks: Check[]): Level {
	return checks.some((c) => c.level === "error") ? "error" : checks.some((c) => c.level === "warn") ? "warn" : "ok";
}
