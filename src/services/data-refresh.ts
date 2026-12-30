import streamDeck from "@elgato/streamdeck";
import { dataDragon } from "./data-dragon";
import { ChampionStats, championStats } from "./champion-stats";
import { itemBuilds } from "./item-builds";
import { runeData } from "./rune-data";
import { buildExtras } from "./build-extras";
import { teamEffects } from "./team-effects";
import { playerProfile } from "./player-profile";
import { gameMode } from "./game-mode";
import { lcuConnector } from "./lcu-connector";
import { getPref } from "./prefs";
import { outcomeOf } from "./lolalytics";
import { toLane } from "./my-lane";
import { detectBuildStyle } from "./build-style";
import { checkPatch, checkStats, patchOf, validBuild, validMatchups, validRunes, worst, type Check, type Level } from "./data-health";

const logger = streamDeck.logger.createScope("DataRefresh");

/** Champions prepared for a session */
const MAIN_CHAMPIONS = 8;
/** Smart Pick candidates of your lane whose draft effects are prepared */
const CANDIDATES = 20;
/** Requests share one rate limit with the draft: never more than two waiting */
const WORKERS = 2;
const PROBE_LANE = "middle";

export interface DataStatus {
	level: Level | "unknown";
	patch: string | null;
	checks: Check[];
	checkedAt: number;
	/** Work in progress, null when idle */
	job: { label: string; done: number; total: number } | null;
	/** How the last preparation ended */
	last: string;
}

/** Checks the data sources and downloads in advance what the next games need. */
class DataRefresh {
	private status: DataStatus = { level: "unknown", patch: null, checks: [], checkedAt: 0, job: null, last: "" };

	get(): DataStatus {
		return this.status;
	}

	/** A draft or a game is on: its own requests come first, and its data must not change under the player. */
	isBusy(): boolean {
		return ["ReadyCheck", "ChampSelect", "GameStart", "InProgress", "Reconnect"].includes(gameMode.getPhase());
	}

	/** Ask every source for the data of one popular champion and look at what comes back. */
	async check(): Promise<void> {
		if (this.status.job || this.isBusy()) return;
		this.status = { ...this.status, job: { label: "Checking", done: 0, total: 0 } };
		try {
			await this.runChecks();
		} finally {
			this.status = { ...this.status, job: null };
		}
	}

	/**
	 * Prepare a session: your champions and the likely picks of your lane.
	 * @param all download everything again instead of only what is missing or old
	 */
	async prepare(all: boolean): Promise<boolean> {
		if (this.status.job || this.isBusy()) return false;
		this.setJob("Checking", 0, 0);
		try {
			if (all) await Promise.all([championStats, itemBuilds, runeData, buildExtras, teamEffects].map((s) => s.markStale()));
			await this.runChecks();
			const { tasks, champions } = await this.plan();
			let done = 0, failed = 0, stopped = false;
			const queue = [...tasks];
			this.setJob("Preparing", 0, tasks.length);
			await Promise.all(Array.from({ length: WORKERS }, async () => {
				for (let task = queue.shift(); task; task = queue.shift()) {
					if (this.isBusy()) { stopped = true; return; }
					if (!(await task().catch(() => false))) failed++;
					this.setJob("Preparing", ++done, tasks.length);
				}
			}));
			const last = stopped ? "Stopped: draft"
				: failed > 0 ? `${failed} of ${tasks.length} missing`
				: champions > 0 ? `${champions} champions ready` : "Open LoL for your picks";
			this.status = { ...this.status, last };
			logger.info(`Preparation (${all ? "all" : "missing"}): ${done}/${tasks.length} done, ${failed} failed, ${champions} champions${stopped ? ", stopped by a draft" : ""}`);
			return !stopped && failed === 0;
		} finally {
			this.status = { ...this.status, job: null };
		}
	}

	private setJob(label: string, done: number, total: number): void {
		this.status = { ...this.status, job: { label, done, total } };
	}

	private async runChecks(): Promise<void> {
		const [latest, game] = await Promise.all([dataDragon.checkForNewVersion(), fetchGamePatch()]);
		const checks = [checkPatch(latest, dataDragon.getVersion(), dataDragon.counts(), game)];

		// Really ask the source: data kept on disk would hide an outage for hours
		await championStats.markStale(`${PROBE_LANE}:`);
		const tiers = await championStats.getLanePicks(PROBE_LANE);
		checks.push(checkStats("Tier list", outcomeOf(`tiers:${PROBE_LANE}`), tiers.length > 0));

		// The most played champion of the lane: if its data is missing or thin, the source is at fault
		const probe = [...tiers].sort((a, b) => b.games - a.games)[0]?.alias ?? "ahri";
		const id = `${probe}:${PROBE_LANE}`;
		await Promise.all([
			...[championStats, runeData, itemBuilds, buildExtras].map((s) => s.markStale(`${id}:`)),
			teamEffects.markStale(`build-team:${id}:`),
		]);
		const [matchups, runes, build, extras, allies] = await Promise.all([
			championStats.getCounters(probe, PROBE_LANE),
			runeData.getRecommendedRunes(probe, PROBE_LANE),
			itemBuilds.getBuild(probe, PROBE_LANE),
			buildExtras.get(probe, PROBE_LANE),
			teamEffects.preload("build-team", probe, PROBE_LANE),
		]);
		const add = (name: string, kind: string, valid: boolean): void => {
			checks.push(checkStats(name, outcomeOf(`${kind}:${id}`), valid));
		};
		add("Matchups", "matchups", validMatchups(matchups));
		add("Runes", "runes", validRunes(runes));
		add("Items", "items", validBuild(build, (i) => dataDragon.isBootsItem(i), (i) => !!dataDragon.getItem(String(i))));
		add("Skills", "skills", (extras?.skills.length ?? 0) > 0 && extras?.spells !== null);
		add("Allies", "allies", allies);

		const level = worst(checks);
		this.status = { ...this.status, checks, level, patch: patchOf(dataDragon.getVersion()), checkedAt: Date.now() };
		const bad = checks.filter((c) => c.level !== "ok").map((c) => `${c.name}: ${c.text}`);
		logger.info(`Data check: ${level}${bad.length > 0 ? ` (${bad.join(", ")})` : ""}`);
	}

	private async plan(): Promise<{ tasks: (() => Promise<boolean>)[]; champions: number }> {
		const shares = await championStats.getLaneShares();
		const mains = await this.mainChampions();
		const wanted = toLane(await getPref("smartPickRole"));

		const picks = mains.flatMap((key) => {
			const champ = dataDragon.getChampionByKey(key);
			const lanes = Object.entries(shares.get(key) ?? {}).sort((a, b) => b[1] - a[1]);
			if (!champ || lanes.length === 0) return [];
			const lane = wanted && (shares.get(key)?.[wanted] ?? 0) >= 0.2 ? wanted : lanes[0][0];
			return [{ alias: ChampionStats.toLolalytics(champ.id), lane }];
		});
		const count = (l: string): number => picks.filter((p) => p.lane === l).length;
		// The role of the settings is only a hint: not the lane to prepare if none of your champions goes there
		const mostPlayed = [...new Set(picks.map((p) => p.lane))].sort((a, b) => count(b) - count(a))[0];
		const myLane = wanted && (picks.length === 0 || count(wanted) > 0) ? wanted : mostPlayed;

		const tasks = picks.flatMap(({ alias, lane }) => [
			async () => {
				const runes = await runeData.getRecommendedRunes(alias, lane);
				if (runes.length === 0) return false;
				// Best Item will ask for the style these runes suggest: prepare that one
				const { style, weak } = detectBuildStyle([], runes[0].primaryStyleId, runes[0].subStyleId, () => [], () => 0);
				return (await itemBuilds.getBuild(alias, lane, style ?? undefined, weak)) !== null;
			},
			async () => (await buildExtras.get(alias, lane)) !== null,
			async () => (await championStats.getCounters(alias, lane)).length > 0,
			async () => (await championStats.getBanThreats(alias, lane, playerProfile.getStatsTier())).length > 0,
		]);
		if (myLane) {
			const candidates = await championStats.getBlindPicks(myLane, playerProfile.getBonusMap(), playerProfile.getStatsTier());
			tasks.push(...candidates.slice(0, CANDIDATES).map((c) => () => teamEffects.preload("build-full", c.alias, myLane)));
		}
		return { tasks, champions: picks.length };
	}

	/** Needs the League client. The profile loads in the background the first time. */
	private async mainChampions(): Promise<string[]> {
		if (!lcuConnector.isConnected()) return [];
		for (let i = 0; i < 20; i++) {
			const mains = playerProfile.getMainChampions(MAIN_CHAMPIONS);
			if (mains.length > 0) return mains;
			await new Promise((r) => setTimeout(r, 500));
		}
		return [];
	}
}

/** Patch of the live game files according to Community Dragon: tells when Data Dragon is late. */
async function fetchGamePatch(): Promise<string | null> {
	try {
		const r = await fetch("https://raw.communitydragon.org/latest/content-metadata.json", { signal: AbortSignal.timeout(10_000) });
		return r.ok ? patchOf(((await r.json()) as { version?: string }).version) : null;
	} catch {
		return null;
	}
}

export const dataRefresh = new DataRefresh();
