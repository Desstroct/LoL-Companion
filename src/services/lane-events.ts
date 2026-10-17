import type { GameEvent, GamePlayer } from "../types/lol";

/**
 * Duel record between two players, from the Live Client kill feed.
 * ChampionKill events are the same public announcements every player sees.
 */
export interface DuelRecord {
	/** Times `me` killed `foe` */
	myKills: number;
	/** Times `foe` killed `me` */
	foeKills: number;
	/** ChampionKill events in the feed, whoever was involved */
	totalKills: number;
	/** ChampionKill events whose killer matched a player in the game */
	resolvedKills: number;
}

const norm = (s: string): string => s.trim().toLowerCase();

/**
 * Every name a player can appear under in an event. The feed has used the
 * Riot ID's game name, the full "name#tag" and the legacy summoner name over
 * time, and bots appear under their champion name, so all of them count.
 * Champion names are only trusted for bots: a human can pick any nickname.
 */
function identities(p: GamePlayer): Set<string> {
	const out = new Set<string>();
	const add = (s: string | undefined): void => {
		if (s && s.trim() !== "") out.add(norm(s));
	};
	add(p.riotIdGameName);
	add(p.summonerName);
	add(p.riotId);
	if (p.riotId?.includes("#")) add(p.riotId.split("#")[0]);
	if (p.isBot) add(p.championName);
	return out;
}

/**
 * Count the kills between `me` and `foe`. Only direct kills count (assists
 * do not). A name that matches nobody is simply not counted, so a format
 * mismatch shows nothing instead of a wrong score; `resolvedKills` lets the
 * caller notice that case.
 */
export function duelRecord(
	events: GameEvent[],
	me: GamePlayer,
	foe: GamePlayer,
	allPlayers: GamePlayer[],
): DuelRecord {
	const meIds = identities(me);
	const foeIds = identities(foe);
	const everyone = allPlayers.map(identities);

	const record: DuelRecord = { myKills: 0, foeKills: 0, totalKills: 0, resolvedKills: 0 };
	for (const e of events) {
		if (e.EventName !== "ChampionKill" || !e.KillerName || !e.VictimName) continue;
		record.totalKills++;

		const killer = norm(e.KillerName);
		const victim = norm(e.VictimName);
		if (everyone.some((ids) => ids.has(killer))) record.resolvedKills++;

		if (meIds.has(killer) && foeIds.has(victim)) record.myKills++;
		else if (foeIds.has(killer) && meIds.has(victim)) record.foeKills++;
	}
	return record;
}

/** "1-2" when the two have fought, empty otherwise. */
export function formatDuel(d: DuelRecord): string {
	return d.myKills + d.foeKills > 0 ? `${d.myKills}-${d.foeKills}` : "";
}

/**
 * A lane opponent who is snowballing: at least `minLead` more kills than
 * deaths. Read from the public scoreboard, no events needed.
 */
export function isFed(p: GamePlayer, minLead = 3): boolean {
	const { kills, deaths } = p.scores;
	return kills - deaths >= minLead;
}
