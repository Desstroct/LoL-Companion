import { dataDragon } from "./data-dragon";
import { ChampionStats } from "./champion-stats";
import { laneOdds, type LaneShares } from "./draft-scoring";
import { toLane } from "./my-lane";
import type { lcuApi } from "./lcu-api";

type ChampSelectSession = NonNullable<Awaited<ReturnType<typeof lcuApi.getChampSelectSession>>>;
type TeamMember = ChampSelectSession["theirTeam"][0];

/** An enemy is taken as the lane opponent from this probability, all visible enemies considered. */
const MIN_LANE_ODDS = 0.6;

/**
 * Find the enemy laner matching your position in champion select.
 *
 * 1. Direct assignedPosition match (most reliable, but drafts usually hide it)
 * 2. The enemy who most probably plays this lane, given the others (`shares`).
 *    Without lane data, Data Dragon tags decide; they call Jarvan or Shyvana a top laner.
 *
 * Returns null rather than a doubtful opponent: a wrong one gives picks built on a handful of games.
 */
export function findEnemyLaner(
	session: ChampSelectSession,
	myPosition: string,
	shares: LaneShares = new Map(),
): { player: TeamMember; alias: string; name: string } | null {
	const myLane = toLane(myPosition);
	if (!myLane) return null;

	// Strategy 1: Direct assignedPosition match
	const directMatch = session.theirTeam.find(
		(p) => toLane(p.assignedPosition) === myLane && p.championId > 0,
	);
	if (directMatch) {
		const champ = dataDragon.getChampionByKey(String(directMatch.championId));
		if (champ) {
			return { player: directMatch, alias: ChampionStats.toLolalytics(champ.id), name: champ.name };
		}
	}

	// Strategy 2: lane inference
	// Pick the enemy whose champion best fits our lane, skipping enemies already
	// assigned to a different position (they belong to another lane).
	const visible = session.theirTeam.filter((p) => p.championId > 0);
	const odds = shares.size > 0
		? laneOdds(visible.map((p) => ({ key: String(p.championId), lane: toLane(p.assignedPosition) ?? undefined })), myLane, shares)
		: [];
	let bestScore = 0;
	let bestResult: { player: TeamMember; alias: string; name: string } | null = null;

	for (const [i, enemy] of visible.entries()) {
		if (toLane(enemy.assignedPosition)) continue; // known, and not ours

		const champ = dataDragon.getChampionByKey(String(enemy.championId));
		if (!champ) continue;

		const score = shares.size > 0 ? (odds[i] >= MIN_LANE_ODDS ? odds[i] : 0) : championLaneScore(champ.tags, myLane);
		if (score > bestScore) {
			bestScore = score;
			bestResult = { player: enemy, alias: ChampionStats.toLolalytics(champ.id), name: champ.name };
		}
	}

	return bestResult;
}

/**
 * Score how likely a champion plays in a given lane (0 = unlikely, higher = more likely).
 * Uses Data Dragon tags with disambiguation for multi-role champions.
 *
 * Examples:
 *   - Mage+Support (Lux, Morgana, Zyra) → high support, low mid
 *   - Pure Mage (Syndra, Viktor) → high mid
 *   - Fighter+Assassin (Lee Sin, Vi) → medium jungle
 *   - Fighter+Tank (Warwick, Amumu) → medium jungle, medium top
 */
function championLaneScore(tags: string[], lane: string): number {
	switch (lane) {
		case "top":
			// Fighter without Assassin → strong top (Darius, Garen, Fiora)
			if (tags.includes("Fighter") && !tags.includes("Assassin")) return 0.9;
			// Tank without Support → likely top (Ornn, Malphite, Sion)
			if (tags.includes("Tank") && !tags.includes("Support")) return 0.8;
			// Fighter+Assassin → could be top or jungle (Riven, Irelia)
			if (tags.includes("Fighter")) return 0.5;
			return 0;

		case "jungle":
			// Fighter+Tank (Warwick, Amumu, Zac, Sejuani)
			if (tags.includes("Fighter") && tags.includes("Tank")) return 0.6;
			// Assassin+Fighter (Lee Sin, Vi, Kha'Zix, Rek'Sai)
			if (tags.includes("Assassin") && tags.includes("Fighter")) return 0.6;
			// Specialist that can jungle (Ivern, Kindred-ish behavior)
			if (tags.includes("Specialist")) return 0.3;
			return 0;

		case "middle":
			// Pure Mage without Support (Syndra, Viktor, Orianna)
			if (tags.includes("Mage") && !tags.includes("Support")) return 0.9;
			// Pure Assassin without Fighter (Zed, Katarina, Fizz)
			if (tags.includes("Assassin") && !tags.includes("Fighter")) return 0.8;
			// Mage+Support → more likely support (Brand, Lux, Zyra)
			if (tags.includes("Mage") && tags.includes("Support")) return 0.3;
			// Assassin+Fighter → could be mid or jungle (Akali, Qiyana)
			if (tags.includes("Assassin")) return 0.4;
			return 0;

		case "bottom":
			if (tags.includes("Marksman")) return 0.9;
			return 0;

		case "support":
			// Support tag → strong signal (Thresh, Nautilus, Lulu)
			if (tags.includes("Support")) return 0.9;
			// Tank+Support already covered above
			return 0;

		default:
			return 0;
	}
}

/**
 * Heuristic: does this champion likely play in the given lane?
 * Wrapper over championLaneScore for backward compatibility.
 */
export function championMatchesLane(champ: { tags: string[] }, lane: string): boolean {
	return championLaneScore(champ.tags, lane) > 0;
}

/** Champions not to ban for the team's sake: those a teammate has declared, and those one is about to ban. */
export function getTeamPlans(session: ChampSelectSession): Set<string> {
	const mates = session.myTeam.filter((p) => p.cellId !== session.localPlayerCellId);
	const cells = new Set(mates.map((p) => p.cellId));
	const keys = [
		...mates.map((p) => p.championId || p.championPickIntent),
		...session.actions.flat().filter((act) => act.type === "ban" && cells.has(act.actorCellId)).map((act) => act.championId),
	];
	return new Set(keys.flatMap((key) => {
		const champ = key > 0 ? dataDragon.getChampionByKey(String(key)) : undefined;
		return champ ? [ChampionStats.toLolalytics(champ.id)] : [];
	}));
}

/**
 * Get set of champion aliases (Lolalytics format) that are banned or already picked.
 */
export function getUnavailableAliases(session: ChampSelectSession): Set<string> {
	const unavailable = new Set<string>();
	const allActions = session.actions.flat();

	for (const act of allActions) {
		if (act.championId <= 0) continue;
		if ((act.type === "ban" && act.completed) || (act.type === "pick" && act.completed)) {
			const champ = dataDragon.getChampionByKey(String(act.championId));
			if (champ) unavailable.add(ChampionStats.toLolalytics(champ.id));
		}
	}
	return unavailable;
}
