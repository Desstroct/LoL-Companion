/**
 * Which lane am I playing? One decision for every action. Pure logic, no I/O.
 *
 * The lane given by the client for this game always wins. A role chosen in the settings used to win instead:
 * someone who once picked Mid got mid champions in every game. And an unknown position used to become "top"
 * without a word. Here an unknown lane is `null`, and the actions say so.
 */

/** Lanes as Lolalytics names them. */
export type Lane = "top" | "jungle" | "middle" | "bottom" | "support";

/**
 * Where the lane comes from:
 *   assigned   - the client, for this game (champ select, or the position shown in game)
 *   remembered - the client, in the champ select of this same game
 *   settings   - the role chosen in the inspector
 *   champion   - the lane this champion is played in most of the time
 */
export type LaneSource = "assigned" | "remembered" | "settings" | "champion";

export interface MyLane {
	lane: Lane;
	source: LaneSource;
	/** False for a role of the settings that the champion's own lanes do not confirm: show it, apply nothing alone */
	sure: boolean;
}

/** A champion's lane is clear from this share of their games. */
const CLEAR_SHARE = 0.6;
/** Under this share of their games in a lane, a champion is not played there. */
const PLAYED_SHARE = 0.1;

/** Champ select ("utility"), Live Client ("UTILITY") and settings names. */
const LANES: Record<string, Lane> = {
	top: "top",
	jungle: "jungle",
	middle: "middle",
	bottom: "bottom",
	utility: "support",
	support: "support",
};

/** Short names for keys and dials. */
export const LANE_LABEL: Record<Lane, string> = { top: "TOP", jungle: "JGL", middle: "MID", bottom: "BOT", support: "SUP" };

/** Lane of a position, null for "", "NONE", "auto" and anything unknown. Never a default. */
export function toLane(position: string | null | undefined): Lane | null {
	const key = (position ?? "").toLowerCase();
	return Object.hasOwn(LANES, key) ? LANES[key] : null;
}

/** The lane a champion is clearly played in, null when it has several or when nothing is known. */
export function championLane(shares: Record<string, number> | undefined): Lane | null {
	const [name, share] = Object.entries(shares ?? {}).sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
	return share >= CLEAR_SHARE ? toLane(name) : null;
}

export interface LaneHints {
	/** Position given by the client for this game */
	assigned?: string | null;
	/** Lane kept from the champ select of this game (see LaneMemory) */
	remembered?: Lane | null;
	/** Role of the settings ("auto" or empty = none) */
	setting?: string | null;
	/** Share of the champion's games per lane, when a champion is known */
	shares?: Record<string, number>;
}

/** The lane to use, null when nothing says it. */
export function decideLane({ assigned, remembered, setting, shares }: LaneHints): MyLane | null {
	const given = toLane(assigned);
	if (given) return { lane: given, source: "assigned", sure: true };
	if (remembered) return { lane: remembered, source: "remembered", sure: true };

	const wanted = toLane(setting);
	const usual = championLane(shares);
	const played = wanted !== null && (shares?.[wanted] ?? 0) >= PLAYED_SHARE;
	// A role left in the settings does not send a champion to a lane it is not played in
	if (wanted && (played || !usual)) return { lane: wanted, source: "settings", sure: played };
	return usual ? { lane: usual, source: "champion", sure: true } : null;
}

/**
 * The lane of the last champ select, for the game that follows: in game the position can be missing.
 * It only serves the champion it was seen with.
 */
export class LaneMemory {
	private seen: { champKey: string; lane: Lane } | null = null;

	/** Called at every poll of the champ select: a role swap or another champion replaces the previous one. */
	observe(championId: number, assignedPosition: string): void {
		const lane = toLane(assignedPosition);
		this.seen = championId > 0 && lane ? { champKey: String(championId), lane } : null;
	}

	recall(champKey: string | undefined): Lane | null {
		return champKey && this.seen?.champKey === champKey ? this.seen.lane : null;
	}

	/** Back to the lobby: that game is over. */
	forget(): void {
		this.seen = null;
	}
}

export const laneMemory = new LaneMemory();

/** One log line each time the lane used changes: tells from a log why some advice was given. */
export class LaneLog {
	private last = new Map<string, string>();

	constructor(private readonly write: (line: string) => void) {}

	/** @param id key or dial, because each one can have its own role */
	note(id: string, lane: MyLane | null): void {
		const line = lane ? `Lane: ${lane.lane} (${lane.source})` : "Lane: unknown, no role given";
		if (this.last.get(id) === line) return;
		this.last.set(id, line);
		this.write(line);
	}

	/** Start again at the next draft. */
	clear(): void {
		this.last.clear();
	}
}
