/**
 * Where a finished game of yours stood at 15 minutes, from the League client's own timeline.
 * No statistics site gives a lane result per matchup, only the result of the game. Pure logic.
 */
import type { CoachInsight } from "./insights";
import { laneOdds, type LaneShares } from "./draft-scoring";

export interface LaneRecord {
	game: number;
	/** Data Dragon numeric keys */
	champion: number;
	foe: number | null;
	lane: string;
	cs: number;
	gold: number;
	foeGold: number | null;
}

export interface TimelinePlayer { participantId: number; teamId: number; championId: number; spell1Id: number; spell2Id: number }
interface FramePlayer { participantId: number; minionsKilled: number; jungleMinionsKilled: number; totalGold: number }
export interface TimelineFrame { timestamp: number; participantFrames: Record<string, FramePlayer> }

const SMITE = 11;
const AT = 15 * 60_000;
/** A frame a minute: the one of 15:00 comes a few tenths of a second late. */
const FRAME_SLACK = 30_000;
/** Certainty needed on the player's own lane, and on the opponent named: at 0.6, 5 to 7% of the names were wrong. */
const SURE = 0.6;
const SURE_FOE = 0.8;
/** Games of the same champion in the same lane before an average is worth showing. */
export const MIN_AVERAGE_GAMES = 3;
/** Gold lead worth a colour: more than one kill. */
const CLEAR_LEAD = 500;

/** Only one Smite in the team says who the jungler is. */
function seats(team: TimelinePlayer[]): { key: string; lane?: string }[] {
	const smites = team.filter((p) => p.spell1Id === SMITE || p.spell2Id === SMITE);
	return team.map((p) => ({ key: String(p.championId), lane: smites.length === 1 && smites[0] === p ? "jungle" : undefined }));
}

/** Null when the game did not reach 15 minutes or when the player's lane is not clear. */
export function laneRecordOf(game: number, players: TimelinePlayer[], frames: TimelineFrame[], myId: number, shares: LaneShares): LaneRecord | null {
	const me = players.find((p) => p.participantId === myId);
	const frame = frames.find((f) => Math.abs(f.timestamp - AT) <= FRAME_SLACK);
	if (!me || !frame) return null;
	const at = (id: number): FramePlayer | undefined => Object.values(frame.participantFrames).find((p) => p.participantId === id);
	const mine = at(myId);
	if (!mine) return null;

	const allies = players.filter((p) => p.teamId === me.teamId);
	const enemies = players.filter((p) => p.teamId !== me.teamId);
	const sure = (team: TimelinePlayer[], lane: string, atLeast: number): TimelinePlayer | undefined => {
		const odds = laneOdds(seats(team), lane, shares);
		return team[odds.findIndex((o) => o >= atLeast)];
	};
	const lane = ["top", "jungle", "middle", "bottom", "support"].find((l) => sure(allies, l, SURE) === me);
	if (!lane) return null;
	const foe = sure(enemies, lane, SURE_FOE);
	return {
		game,
		champion: me.championId,
		lane,
		foe: foe?.championId ?? null,
		cs: mine.minionsKilled + mine.jungleMinionsKilled,
		gold: mine.totalGold,
		foeGold: (foe && at(foe.participantId)?.totalGold) ?? null,
	};
}

/** The lane of one game next to the player's other games on the same champion and lane. */
export function laneInsight(record: LaneRecord, others: LaneRecord[], nameOf: (champion: number) => string): CoachInsight {
	// A support does not farm: gold is what compares
	const [unit, amount]: [string, (r: LaneRecord) => number] = record.lane === "support" ? ["gold", (r) => r.gold] : ["CS", (r) => r.cs];
	const same = others.filter((r) => r.game !== record.game && r.champion === record.champion && r.lane === record.lane);
	const average = same.reduce((t, r) => t + amount(r), 0) / same.length;
	const versusSelf = same.length >= MIN_AVERAGE_GAMES ? `your avg ${Math.round(average)} (${same.length}g)` : "no average yet";
	const label = "LAST GAME · GOLD AT 15";
	const farm = `${amount(record)} ${unit}`;
	const onKey = (gold: string): string => ["GOLD @15", gold, ...(unit === "CS" ? [farm] : []), ...(same.length >= MIN_AVERAGE_GAMES ? [`avg ${Math.round(average)}`] : [])].join("\n");
	const detail = `${amount(record)} ${unit} · ${versusSelf}`;
	if (record.foe === null || record.foeGold === null) return { label, value: `${record.gold} gold`, detail, key: onKey(`${record.gold}g`), color: "#AAAAAA" };
	const lead = record.gold - record.foeGold;
	const signed = `${lead > 0 ? "+" : ""}${lead}g`;
	return {
		label,
		key: onKey(signed),
		value: `${signed} · ${nameOf(record.foe)}`,
		detail,
		color: lead >= CLEAR_LEAD ? "#2ECC71" : lead <= -CLEAR_LEAD ? "#E74C3C" : "#AAAAAA",
	};
}
