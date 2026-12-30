import {
	action,
	DialRotateEvent,
	DialDownEvent,
	DialUpEvent,
	KeyDownEvent,
	KeyUpEvent,
	SingletonAction,
	TouchTapEvent,
	WillAppearEvent,
	WillDisappearEvent,
	type DialAction,
	type KeyAction,
} from "@elgato/streamdeck";
import streamDeck from "@elgato/streamdeck";
import { lcuConnector } from "../services/lcu-connector";
import { KEY, photoKey, showKey, showText } from "../services/key-image";
import { lcuApi } from "../services/lcu-api";
import { gameMode } from "../services/game-mode";
import { dataDragon } from "../services/data-dragon";
import { championStats, ChampionStats, type PickResult } from "../services/champion-stats";
import { getChampionIcon, prefetchChampionIcons } from "../services/lol-icons";
import { teamEffects, guessLanes } from "../services/team-effects";
import { findEnemyLaner, getUnavailableAliases, getTeamPlans } from "../services/champ-select-utils";
import { playerProfile } from "../services/player-profile";
import { getPref, setPref } from "../services/prefs";
import { measured, rankPicks, shownMode, PICK_MODES, type PickMode, type RankedPick } from "../services/pick-ranking";
import type { BanThreat } from "../services/draft-scoring";
import { clearlyLosing } from "../services/insights";
import { HoldDetector } from "../services/hold";
import { decideLane, toLane, LaneLog, LANE_LABEL, type Lane } from "../services/my-lane";

const logger = streamDeck.logger.createScope("SmartPick");

/** One setting for every key, kept from one draft to the next. */
async function savedMode(): Promise<PickMode> {
	const saved = await getPref("smartPickMode");
	return PICK_MODES.find((m) => m === saved) ?? "yours";
}

const MODE_LABEL: Record<PickMode, string> = { yours: "Yours", mix: "Mix", counter: "Counter" };

/**
 * What is said about a pick. The percentage is always the measured win rate (matchup and teams): the bonus for
 * knowing the champion decides the order, but it is not a chance to win and is never shown as one.
 */
function verdict(p: RankedPick): { tag: string; percent: string; color: string } {
	const wr = measured(p);
	return {
		tag: p.hard ? "RISKY" : p.isNew ? "TRY" : "",
		percent: `${wr.toFixed(0)}%`,
		color: p.hard ? KEY.caution : p.isNew ? KEY.even : wr < 49 ? KEY.bad : wr >= 51 ? KEY.good : KEY.even,
	};
}

/** The key says what to do with the champion: play it (yours), try it (not yours), or beware. */
function pickKey(p: RankedPick, icon: string | null): string {
	const { percent } = verdict(p);
	const [word, color] = p.hard ? ["RISKY", KEY.caution] : !p.comfort ? ["TRY", KEY.even] : ["PICK", measured(p) < 49 ? KEY.caution : KEY.good];
	return photoKey({ art: icon, big: percent, word, color, name: p.name });
}

/** Champions of yours a ban is chosen for, before you declare one. */
const POOL_SIZE = 4;

/** An empty answer is asked again after this: the first minutes of an install, or a short outage. */
const RETRY_EMPTY_MS = 15_000;

interface SmartPickState {
	viewIndex: number;
	/** What is drawn; empty = draw again */
	lastHash: string;
	/** The last ban advice was empty */
	noBans: boolean;
	/** What is being loaded: an answer for anything else came too late and is dropped */
	wanted: string;
	/** Kind of advice and lane on screen. When it changes, nothing of the previous one may stay */
	view: string;
	/** Number of the last poll that decided what to show */
	poll: number;
	/** When an empty answer may be asked again */
	retryAt: number;
	/** Picks as scored, before the mode re-ranks them */
	basePicks: PickResult[];
	lastPicks: RankedPick[];
	lastInfo: string;
	/** Lane the picks are for */
	lane: Lane | null;
	mode: PickMode;
}

type SmartPickSettings = {
	/** No longer read: the role is one global setting, the one the inspector shows (see settingRole) */
	role?: string;
};

/**
 * Smart Pick action — suggests the best champion to play considering:
 *   1. Counter strength vs your specific lane opponent
 *   2. Measured effect of your allies and of the other enemies
 *
 * If the lane opponent isn't identified yet, falls back to scoring
 * against all locked enemies. Picks refresh automatically as allies
 * and enemies lock in.
 *
 * Key / dial press: force refresh
 * Dial rotate: scroll through suggestions
 * Touch: refresh
 */
@action({ UUID: "com.desstroct.lol-api.smart-pick" })
export class SmartPick extends SingletonAction<SmartPickSettings> {
	private pollInterval: ReturnType<typeof setInterval> | null = null;
	private actionStates = new Map<string, SmartPickState>();
	private pollCount = 0;
	private laneLog = new LaneLog((line) => logger.info(line));
	/** Tap vs hold on keys and the dial push */
	private hold = new HoldDetector((id) => this.longPress(id));

	override async onWillAppear(ev: WillAppearEvent<SmartPickSettings>): Promise<void> {
		this.getState(ev.action.id);
		this.startPolling();
		const roleLabel = await this.idleLabel();
		if (ev.action.isDial()) {
			await ev.action.setFeedbackLayout("layouts/smart-pick.json");
			return ev.action.setFeedback({
				title: `Smart Pick · ${roleLabel}`,
				champ1_icon: "", champ1_name: "", champ1_wr: "",
				champ2_icon: "", champ2_name: "Waiting...", champ2_wr: "",
				champ3_icon: "", champ3_name: "", champ3_wr: "",
			});
		}
		return showText(ev.action, `Smart\n${roleLabel}`);
	}

	/**
	 * Role of the settings, null for "auto". The inspector reads and writes this same global setting: with a
	 * role per key as well, a new key showed "Auto" while a role saved earlier was used.
	 */
	private async settingRole(): Promise<Lane | null> {
		return toLane(await getPref("smartPickRole"));
	}

	/** Between drafts: the role comes from the client, "AUTO/MID" names the one used when it gives none. */
	private async idleLabel(): Promise<string> {
		const lane = await this.settingRole();
		return lane ? `AUTO/${LANE_LABEL[lane]}` : "AUTO";
	}

	override onWillDisappear(ev: WillDisappearEvent<SmartPickSettings>): void | Promise<void> {
		this.actionStates.delete(ev.action.id);
		this.hold.cancel(ev.action.id);
		if (this.actions.length === 0) this.stopPolling();
	}

	/** Key: tap refreshes the suggestions, hold (0.5s) cycles the ranking mode. */
	override onKeyDown(ev: KeyDownEvent<SmartPickSettings>): void {
		this.hold.down(ev.action.id);
	}

	override async onKeyUp(ev: KeyUpEvent<SmartPickSettings>): Promise<void> {
		if (!this.hold.up(ev.action.id)) return;
		await this.refresh(ev.action.id);
	}

	/** Load and draw again what is on screen. */
	private async refresh(actionId: string): Promise<void> {
		const state = this.getState(actionId);
		state.lastHash = "";
		state.wanted = "";
		await this.updateSmartPick();
	}

	override async onDialRotate(ev: DialRotateEvent<SmartPickSettings>): Promise<void> {
		const state = this.getState(ev.action.id);
		if (state.lastPicks.length === 0) return;
		// Scroll by 1 champion at a time, clamped so 3 picks are always visible
		const maxStart = Math.max(0, state.lastPicks.length - 3);
		state.viewIndex = Math.max(0, Math.min(state.viewIndex + ev.payload.ticks, maxStart));
		await this.renderDialPick(ev.action, state);
	}

	override onDialDown(ev: DialDownEvent<SmartPickSettings>): void {
		this.hold.down(ev.action.id);
	}

	override async onDialUp(ev: DialUpEvent<SmartPickSettings>): Promise<void> {
		if (!this.hold.up(ev.action.id)) return;
		await this.refresh(ev.action.id);
	}

	/** Hold: switch to the next ranking mode and redraw from the picks already scored. */
	private async longPress(actionId: string): Promise<void> {
		const a = this.actions.find((x) => x.id === actionId);
		if (!a) return;
		const state = this.getState(actionId);

		// Nothing to re-rank outside a pick phase (ban advice, waiting, no data)
		if (state.basePicks.length === 0 || state.lastHash.startsWith("ban:")) {
			await a.showAlert();
			return;
		}

		const mode = PICK_MODES[(PICK_MODES.indexOf(state.mode) + 1) % PICK_MODES.length];
		this.setMode(state, mode);
		await setPref("smartPickMode", mode); // the other keys follow at their next poll

		if (a.isKey()) {
			// Name the mode for a moment, then show the new top pick
			await showText(a, `Mode\n${MODE_LABEL[state.mode]}`);
			setTimeout(() => {
				this.renderCurrent(a, state).catch((e) => logger.error(`renderCurrent error: ${e}`));
			}, 1500);
		} else {
			await this.renderCurrent(a, state);
		}
	}

	private setMode(state: SmartPickState, mode: PickMode): void {
		state.mode = mode;
		state.viewIndex = 0;
		state.lastPicks = rankPicks(state.basePicks, mode);
	}

	/** Draw the current ranking on a key (top pick) or a dial (three at a time). */
	private async renderCurrent(
		a: DialAction<SmartPickSettings> | KeyAction<SmartPickSettings>,
		state: SmartPickState,
	): Promise<void> {
		const picks = state.lastPicks;
		if (picks.length === 0) return;
		if (a.isDial()) {
			await this.renderDialPick(a, state);
			return;
		}
		const best = picks[0];
		const icon = await getChampionIcon(best.alias);
		if (state.lastPicks !== picks) return; // another lane or draft while the icon was loading
		await showKey(a, pickKey(best, icon));
	}

	/** Replace everything on screen by a message: no champion of an earlier view may stay beside it. */
	private async showMessage(
		a: DialAction<SmartPickSettings> | KeyAction<SmartPickSettings>,
		title: string,
		text: string,
		keyTitle: string,
	): Promise<void> {
		if (a.isDial()) {
			await a.setFeedback({
				title,
				champ1_icon: "", champ1_name: "", champ1_wr: "",
				champ2_icon: "", champ2_name: text, champ2_wr: "",
				champ3_icon: "", champ3_name: "", champ3_wr: "",
			});
		} else {
			await showText(a, keyTitle);
		}
	}

	/** Forget what was shown and drop the answers still on their way. */
	private clearState(state: SmartPickState, poll: number): void {
		state.lastHash = "";
		state.wanted = "";
		state.view = "";
		state.poll = poll;
		state.viewIndex = 0;
		state.basePicks = [];
		state.lastPicks = [];
	}

	/** The same message everywhere, when there is no draft advice to give. */
	private async showIdle(text: string, keyTitle: string, poll: number): Promise<void> {
		for (const a of this.actions) {
			const state = this.getState(a.id);
			if (poll < state.poll) continue;
			this.clearState(state, poll);
			await this.showMessage(a, "Smart Pick", text, keyTitle);
		}
	}

	override async onTouchTap(ev: TouchTapEvent<SmartPickSettings>): Promise<void> {
		await this.refresh(ev.action.id);
	}

	private getState(actionId: string): SmartPickState {
		let s = this.actionStates.get(actionId);
		if (!s) {
			s = { viewIndex: 0, lastHash: "", wanted: "", view: "", poll: 0, retryAt: 0, noBans: false, lane: null, basePicks: [], lastPicks: [], lastInfo: "", mode: "yours" };
			this.actionStates.set(actionId, s);
		}
		return s;
	}

	private async renderDialPick(
		a: DialAction<SmartPickSettings> | KeyAction<SmartPickSettings>,
		state: SmartPickState,
	): Promise<void> {
		if (!a.isDial()) return;
		const picks = state.lastPicks;
		if (picks.length === 0) return;

		const startIdx = state.viewIndex;
		const total = picks.length;

		// Page indicator: "1-3 / 10"
		const endIdx = Math.min(startIdx + 3, total);
		const pageLabel = `${startIdx + 1}-${endIdx} / ${total}`;
		const modeTag = ` · ${MODE_LABEL[shownMode(state.basePicks, state.mode)]}`;
		const titleStr = `${state.lastInfo}${modeTag}  ${pageLabel}`;

		// Resolve up to 3 visible picks
		const slots = await Promise.all(
			[0, 1, 2].map(async (col) => {
				const idx = startIdx + col;
				if (idx >= total) return { icon: "", name: "", wr: "" as string | { value: string; color: string } };
				const pick = picks[idx];
				const { tag, percent, color } = verdict(pick);
				const icon = await getChampionIcon(pick.alias);
				const star = pick.comfort ? "★" : "";
				const maxLen = pick.comfort ? 8 : 9;
				const shortName = star + (pick.name.length > maxLen ? pick.name.slice(0, maxLen - 1) + "…" : pick.name);
				return {
					icon: icon ?? "",
					name: shortName,
					wr: { value: tag ? `${tag} ${percent}` : percent, color } as string | { value: string; color: string },
				};
			}),
		);

		// Another lane, draft or page while the icons were loading
		if (state.lastPicks !== picks || state.viewIndex !== startIdx) return;
		await a.setFeedback({
			title: titleStr,
			champ1_icon: slots[0].icon, champ1_name: slots[0].name, champ1_wr: slots[0].wr,
			champ2_icon: slots[1].icon, champ2_name: slots[1].name, champ2_wr: slots[1].wr,
			champ3_icon: slots[2].icon, champ3_name: slots[2].name, champ3_wr: slots[2].wr,
		});
	}

	private startPolling(): void {
		if (this.pollInterval) return;
		this.updateSmartPick().catch((e) => logger.error(`updateSmartPick error: ${e}`));
		this.pollInterval = setInterval(() => this.updateSmartPick().catch((e) => logger.error(`updateSmartPick error: ${e}`)), 2000);
	}

	private stopPolling(): void {
		if (this.pollInterval) {
			clearInterval(this.pollInterval);
			this.pollInterval = null;
		}
	}

	private async updateSmartPick(): Promise<void> {
		// Polls overlap when an answer is slow: a newer one always has the last word
		const poll = ++this.pollCount;

		if (!lcuConnector.isConnected()) return this.showIdle("Offline", "Smart\nOffline", poll);
		if (gameMode.isARAM()) return this.showIdle("N/A in ARAM", "Pick\nN/A ARAM", poll);
		if (gameMode.isArena()) return this.showIdle("N/A in Arena", "Pick\nN/A Arena", poll);

		const phase = await lcuApi.getGameflowPhase();
		if (phase !== "ChampSelect") {
			this.laneLog.clear();
			for (const a of this.actions) {
				const state = this.getState(a.id);
				if (poll < state.poll) continue;
				this.clearState(state, poll);
				const roleLabel = await this.idleLabel();
				await this.showMessage(a, `Smart Pick · ${roleLabel}`, "Waiting...", `Smart\n${roleLabel}`);
			}
			return;
		}

		const session = await lcuApi.getChampSelectSession();
		if (!session) return;

		const localCell = session.localPlayerCellId;
		const me = session.myTeam.find((p) => p.cellId === localCell);

		// Stop updating once our pick is locked — suggestions are no longer useful
		const isLocked = session.actions.flat().some(
			(act) => act.actorCellId === localCell && act.type === "pick" && act.completed && act.championId > 0,
		);
		if (isLocked) return;

		// First start on this computer: champions are still being downloaded
		if (!dataDragon.isReady()) return this.showIdle("Loading...", "Smart\nLoading...", poll);

		// Ban phase: suggest bans (worst matchups for our hovered pick) instead of picks
		const inBanPhase = session.actions.flat().some(
			(act) => act.type === "ban" && act.isInProgress && !act.completed,
		);

		// Without a role from the client, a hovered champion can tell the lane
		const hovered = me && (inBanPhase ? me.championPickIntent || me.championId : me.championId || me.championPickIntent);
		const needsLane = !toLane(me?.assignedPosition);
		const shares = needsLane && hovered ? (await championStats.getLaneShares()).get(String(hovered)) : undefined;

		for (const a of this.actions) {
			const state = this.getState(a.id);
			const mine = decideLane({ assigned: me?.assignedPosition, setting: await this.settingRole(), shares });
			if (poll < state.poll) continue;
			state.poll = poll;
			this.laneLog.note(a.id, mine);
			state.lane = mine?.lane ?? null;

			if (!mine) {
				this.clearState(state, poll);
				await this.showMessage(a, "No role given: set it in settings", "Set role", inBanPhase ? "Ban\nSet role" : "Smart\nSet role");
			} else if (inBanPhase) {
				await this.updateBanAdvice(a, session, mine.lane, state, poll);
			} else {
				await this.updatePicks(a, session, mine.lane, state, poll);
			}
		}
	}

	/** Start a view. If the one on screen was for another lane or purpose, wipe it before anything loads. */
	private async openView(
		a: DialAction<SmartPickSettings> | KeyAction<SmartPickSettings>,
		state: SmartPickState,
		view: string,
		poll: number,
		title: string,
		keyTitle: string,
	): Promise<void> {
		if (state.view === view) return;
		this.clearState(state, poll);
		state.view = view;
		await this.showMessage(a, title, "Searching…", keyTitle);
	}

	/** True when this content must be loaded: neither on screen nor on its way. */
	private mustLoad(state: SmartPickState, hash: string, empty: boolean): boolean {
		if (hash === state.lastHash && !(empty && Date.now() >= state.retryAt)) return false;
		if (hash === state.wanted) return false;
		state.wanted = hash;
		return true;
	}

	/** Your champions of this lane, the ones you play most first. */
	private async lanePool(lane: Lane, tier: string): Promise<string[]> {
		const personal = playerProfile.getBonusMap();
		if (personal.size === 0) return [];
		const mains = playerProfile.getMainChampions(personal.size);
		const rank = (name: string): number => mains.indexOf(dataDragon.getChampionByName(name)?.key ?? "");
		return (await championStats.getBlindPicks(lane, personal, tier))
			.filter((p) => p.comfort)
			.sort((x, y) => rank(x.name) - rank(y.name))
			.map((p) => p.alias);
	}

	/**
	 * The bans to propose and for whom: the champion you declared; before that, or without data for it,
	 * the ones you may play; and when none is yours in this lane, the lane's strongest.
	 */
	private async findBans(declared: string | null, pool: string[], lane: Lane, tier: string, excluded: Set<string>): Promise<{ kind: "pick" | "pool" | "lane"; threats: BanThreat[] }> {
		const top = (list: BanThreat[]): BanThreat[] => list.filter((t) => !excluded.has(t.alias)).slice(0, 3);
		const forPick = declared ? top(await championStats.getBanThreats(declared, lane, tier)) : [];
		if (forPick.length > 0) return { kind: "pick", threats: forPick };
		const forPool = pool.length > 0 ? top(await championStats.getPoolBans(pool, lane, tier)) : [];
		if (forPool.length > 0) return { kind: "pool", threats: forPool };
		return { kind: "lane", threats: top(await championStats.getLaneBans(lane, tier)) };
	}

	/**
	 * Ban Advisor — during the ban phase, the champions whose ban gives back the most (see findBans).
	 * Shows OUR win rate vs each threat and how often it is the opponent; how often only, for the lane's strongest.
	 */
	private async updateBanAdvice(
		a: DialAction<SmartPickSettings> | KeyAction<SmartPickSettings>,
		session: NonNullable<Awaited<ReturnType<typeof lcuApi.getChampSelectSession>>>,
		lane: Lane,
		state: SmartPickState,
		poll: number,
	): Promise<void> {
		const me = session.myTeam.find((p) => p.cellId === session.localPlayerCellId);
		const champ = dataDragon.getChampionByKey(String((me && (me.championPickIntent || me.championId)) || 0));
		const declared = champ ? ChampionStats.toLolalytics(champ.id) : null;
		const unavailable = getUnavailableAliases(session);

		const label = LANE_LABEL[lane];
		await this.openView(a, state, `ban:${declared}:${lane}`, poll, `BAN ${label}`, `BAN ${label}\nSearching...`);

		const tier = playerProfile.getStatsTier();
		const own = await this.lanePool(lane, tier);
		if (state.poll !== poll) return; // a newer poll goes on from here
		const pool = own.filter((alias) => !unavailable.has(alias)).slice(0, POOL_SIZE);
		const excluded = new Set([...unavailable, ...own, ...(declared ? [declared] : []), ...getTeamPlans(session)]);
		const hash = `ban:${declared}:${lane}:${tier}:${pool.join(",")}:${[...excluded].sort().join(",")}`;
		if (!this.mustLoad(state, hash, state.noBans)) return;

		try {
			// Ranked by what the ban gives back per game: how often the threat is your opponent x how much
			// it hurts. Ranking by lowest win rate alone proposed champions seen in ~0.1% of games.
			const { kind, threats } = await this.findBans(declared, pool, lane, tier, excluded);
			if (state.wanted !== hash) return; // the draft moved on meanwhile
			const title = `BAN ${label} · ${kind === "pick" ? `for ${champ?.name}` : kind === "pool" ? "your champions" : "lane threats"}`;

			// Personal matchup memory: "!" when you have lost most of your games against it (chance ruled out)
			const enemyRecords = playerProfile.getEnemyRecordMap();
			const struggles = (threatName: string): string => {
				const key = dataDragon.getChampionByName(threatName)?.key;
				const rec = key ? enemyRecords.get(key) : undefined;
				return rec && clearlyLosing(rec) ? "!" : "";
			};

			state.lastHash = hash;
			state.noBans = threats.length === 0;
			const figures = (t: BanThreat): string => kind === "lane" ? `${t.share.toFixed(1)}% seen` : `${t.winRateVs.toFixed(0)}%·${t.share.toFixed(1)}%${struggles(t.name)}`;
			logger.info(`Bans for ${lane} (${kind}${kind === "pool" ? ` of ${pool.length}` : ""}): ${threats.map((t) => t.name).join(", ")}`);

			if (threats.length === 0) {
				state.wanted = "";
				state.retryAt = Date.now() + RETRY_EMPTY_MS;
				await this.showMessage(a, title, "No data", `BAN ${label}\nNo data`);
				return;
			}

			prefetchChampionIcons(threats.map((t) => t.alias));

			if (a.isDial()) {
				const slots = await Promise.all(
					[0, 1, 2].map(async (col) => {
						const t = threats[col];
						if (!t) return { icon: "", name: "", wr: "" as string | { value: string; color: string } };
						const icon = await getChampionIcon(t.alias);
						// Colour by impact (win rate points per game the ban gives back): the top bans of 50
						// champions had a median of 0.105 and quartiles of 0.082 / 0.137
						const wrColor = t.impact >= 0.12 ? "#E74C3C" : t.impact >= 0.08 ? "#F1C40F" : "#95A5A6";
						const shortName = t.name.length > 9 ? t.name.slice(0, 8) + "…" : t.name;
						return {
							icon: icon ?? "",
							name: shortName,
							// "47%·2.3%": your win rate against it, and how often it is your opponent
							wr: { value: figures(t), color: wrColor } as string | { value: string; color: string },
						};
					}),
				);
				if (state.wanted !== hash) return;
				await a.setFeedback({
					title,
					champ1_icon: slots[0].icon, champ1_name: slots[0].name, champ1_wr: slots[0].wr,
					champ2_icon: slots[1].icon, champ2_name: slots[1].name, champ2_wr: slots[1].wr,
					champ3_icon: slots[2].icon, champ3_name: slots[2].name, champ3_wr: slots[2].wr,
				});
			} else {
				const top = threats[0];
				const icon = await getChampionIcon(top.alias);
				if (state.wanted !== hash) return;
				// The figures are on the dial: a key only has to say who
				await showKey(a, photoKey({ art: icon, sign: "ban", word: "BAN", color: KEY.bad, name: top.name }));
			}
		} catch (e) {
			logger.error(`Ban advice error: ${e}`);
			if (state.wanted === hash) state.wanted = "";
		}
	}

	private async updatePicks(
		a: DialAction<SmartPickSettings> | KeyAction<SmartPickSettings>,
		session: NonNullable<Awaited<ReturnType<typeof lcuApi.getChampSelectSession>>>,
		lane: Lane,
		state: SmartPickState,
		poll: number,
	): Promise<void> {
		const label = LANE_LABEL[lane];
		await this.openView(a, state, `picks:${lane}`, poll, `Smart · ${label}`, `Smart ${label}\nSearching...`);

		// Score against the lane opponent when one is identified, else rank the lane's best champions.
		// Averaging over every locked enemy instead rested on matchups with 1-30 games (Lulu top...).
		const shares = await championStats.getLaneShares();
		if (state.poll !== poll) return; // a newer poll goes on from here
		const enemyResult = findEnemyLaner(session, lane, shares);
		// Everybody else already picked, for the team part of the score
		const others = (players: typeof session.myTeam, skip?: number) => guessLanes(
			players
				.filter((p) => p.championId > 0 && p.cellId !== skip)
				.map((p) => ({
					key: String(p.championId),
					lane: toLane(p.assignedPosition) ?? undefined,
				})),
			lane,
			shares,
		);
		const allies = others(session.myTeam, session.localPlayerCellId);
		const enemies = others(session.theirTeam, enemyResult?.player.cellId);
		const enemyAliases = enemyResult ? [enemyResult.alias] : [];
		const titleFor = (isBlind: boolean): string => `${isBlind ? "Blind" : "Smart"} · ${label}`;
		let blind = !enemyResult;
		let titleStr = titleFor(blind);

		// Personal data (mastery + recent WR) — triggers background refresh when stale
		const personalBonuses = playerProfile.getBonusMap();

		const unavailable = getUnavailableAliases(session);

		// Whether the lanes of the champions are known matters too: they filter the list
		const hash = `${blind ? "blind" : "smart"}:${lane}:${shares.size > 0}:${[...unavailable].sort().join(",")}:${enemyAliases.join(",")}:${[...enemies, ...allies].map((p) => `${p.key}${p.lane}`).join(",")}:p${playerProfile.getVersion()}`;
		const mode = await savedMode();
		if (state.poll !== poll) return;
		const modeChanged = mode !== state.mode;
		if (modeChanged) this.setMode(state, mode);
		if (!this.mustLoad(state, hash, state.basePicks.length === 0)) {
			if (hash === state.lastHash && (a.isDial() || modeChanged)) await this.renderCurrent(a, state);
			return;
		}

		if (a.isDial()) {
			await a.setFeedback({
				title: titleStr,
				champ1_icon: "", champ1_name: "", champ1_wr: "",
				champ2_icon: "", champ2_name: "Searching…", champ2_wr: "",
				champ3_icon: "", champ3_name: "", champ3_wr: "",
			});
		} else {
			await showText(a, `Smart ${label}\nSearching...`);
		}

		try {
			// Combined score: counter WR vs enemy(ies) (or the lane's tier list win rate when blind)
			// + personal bonus; the team part is added below
			const personal = personalBonuses.size > 0 ? personalBonuses : undefined;
			const usable = (list: Awaited<ReturnType<typeof championStats.getBlindPicks>>) => list.filter((p) => !unavailable.has(p.alias));
			let picks = blind ? [] : usable(await championStats.getBestOverallPick(enemyAliases, lane, personal));
			// Too few known matchups to fill the display: the lane tier list says more
			if (picks.length < 3) {
				blind = true;
				titleStr = titleFor(true);
				picks = usable(await championStats.getBlindPicks(lane, personal, playerProfile.getStatsTier()));
			} else {
				// Your champion must not vanish because this matchup is rare: its win rate in the lane stands in
				const listed = new Set(picks.map((p) => p.alias));
				const mine = usable(await championStats.getBlindPicks(lane, personal)).filter((p) => p.comfort && !listed.has(p.alias));
				picks = [...picks, ...mine.map((p) => ({ ...p, noMatchup: true }))].sort((x, y) => y.score - x.score);
			}
			if (state.wanted !== hash) return; // the lane or the draft changed meanwhile

			state.lastInfo = titleStr;
			state.lastHash = hash;
			if (picks.length > 0 && enemies.length + allies.length > 0) {
				// The first time this takes a few seconds: show the lane ranking meanwhile
				state.basePicks = picks;
				state.lastPicks = rankPicks(picks, state.mode);
				state.viewIndex = 0;
				await this.renderCurrent(a, state);
				// Only the first ones get their team effect: yours must be among them
				picks = await teamEffects.refine([...picks.filter((p) => p.comfort), ...picks.filter((p) => !p.comfort)], lane, enemies, allies);
				if (state.wanted !== hash) return;
			}
			state.basePicks = picks;
			state.lastPicks = rankPicks(picks, state.mode);
			logger.info(`${blind ? "Blind" : "Matchup"} picks for ${lane}: ${picks.length} (top ${picks.slice(0, 3).map((p) => `${p.name} ${p.score}`).join(", ")})`);
			prefetchChampionIcons(picks.slice(0, 9).map((p) => p.alias));

			if (picks.length === 0) {
				state.wanted = "";
				state.retryAt = Date.now() + RETRY_EMPTY_MS;
				await this.showMessage(a, titleStr, "No data", `Smart ${label}\nNo data`);
				return;
			}
			state.viewIndex = 0;
			await this.renderCurrent(a, state);
		} catch (e) {
			logger.error(`Smart Pick error: ${e}`);
			if (state.wanted !== hash) return;
			state.wanted = "";
			await this.showMessage(a, titleStr, "Error", `Smart ${label}\nError`);
		}
	}
}


