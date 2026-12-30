import streamDeck from "@elgato/streamdeck";
import { lcuApi } from "./lcu-api";
import { championStats } from "./champion-stats";
import { dataDragon } from "./data-dragon";
import { DiskCache } from "./disk-cache";
import { laneInsight, laneRecordOf, type LaneRecord, type TimelineFrame, type TimelinePlayer } from "./lane-record";
import type { CoachInsight, PlayedGame } from "./insights";

const logger = streamDeck.logger.createScope("LaneRecords");

/** Games looked at, about what the client lists. */
const KEPT = 60;
/** The timeline of a game can come a little after the game itself. */
const TIMELINE_DELAY_MS = 60 * 60_000;

/** The state at 15 minutes of the player's last games, read once each and kept on disk. */
class LaneRecords {
	/** null = nothing to say about that game (over before 15 minutes, unclear lane) */
	private cache = new DiskCache<LaneRecord | null>("lane-records.json", 10 * 365 * 24 * 60 * 60 * 1000, 500);
	private known: LaneRecord[] = [];
	private account = "";
	private running = false;

	/** The lane of the last game, null when there is nothing sure to say about it. */
	insight(puuid: string, games: PlayedGame[]): CoachInsight | null {
		const last = games.at(-1);
		const record = puuid === this.account ? this.known.find((r) => r.game === last?.id) : undefined;
		return record ? laneInsight(record, this.known, (id) => dataDragon.getChampionByKey(String(id))?.name ?? `#${id}`) : null;
	}

	/** Read the games not read yet, one at a time, newest first. */
	async update(puuid: string, games: PlayedGame[]): Promise<void> {
		if (this.running || !puuid) return;
		this.running = true;
		try {
			const shares = await championStats.getLaneShares();
			const known: LaneRecord[] = [];
			let reads = 0;
			for (const { id, at } of games.slice(-KEPT).reverse()) {
				const key = `${puuid}:${id}`;
				let record = (await this.cache.getRaw(key))?.data;
				// Without the lanes nobody can be placed: wait rather than note "unclear" for good
				if (record === undefined && shares.size > 0) {
					reads++;
					record = await this.read(id, at, puuid, shares);
					if (record !== undefined) await this.cache.set(key, record);
				}
				if (record) known.push(record);
			}
			this.known = known;
			this.account = puuid;
			if (reads > 0) logger.info(`${reads} games read, ${known.length} with a clear lane at 15 minutes`);
		} finally {
			this.running = false;
		}
	}

	/** undefined = to be asked again: the client did not answer, or the timeline is not there yet */
	private async read(id: number, at: number, puuid: string, shares: Parameters<typeof laneRecordOf>[4]): Promise<LaneRecord | null | undefined> {
		const [game, timeline] = await Promise.all([
			lcuApi.get<{ participants?: TimelinePlayer[]; participantIdentities?: { participantId: number; player?: { puuid?: string } }[] }>(`/lol-match-history/v1/games/${id}`),
			lcuApi.get<{ frames?: TimelineFrame[] }>(`/lol-match-history/v1/game-timelines/${id}`),
		]);
		const me = game?.participantIdentities?.find((p) => p.player?.puuid === puuid)?.participantId;
		if (!game?.participants || me === undefined) return undefined;
		if (!timeline?.frames?.length) return Date.now() - at > TIMELINE_DELAY_MS ? null : undefined;
		return laneRecordOf(id, game.participants, timeline.frames, me, shares);
	}

	async flushCache(): Promise<void> {
		await this.cache.flush();
	}
}

export const laneRecords = new LaneRecords();
