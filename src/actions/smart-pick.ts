import {
	action,
	DidReceiveSettingsEvent,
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
import { lcuApi } from "../services/lcu-api";
import { gameMode } from "../services/game-mode";
import { dataDragon } from "../services/data-dragon";
import { championStats, ChampionStats } from "../services/champion-stats";
import { getChampionIcon, prefetchChampionIcons } from "../services/lol-icons";
import { teamEffects, guessLanes } from "../services/team-effects";
import { playedInLane } from "../services/draft-scoring";
import { findEnemyLaner, getUnavailableAliases } from "../services/champ-select-utils";
import { playerProfile } from "../services/player-profile";
import { getPref, setPref } from "../services/prefs";
import { HoldDetector } from "../services/hold";

const logger = streamDeck.logger.createScope("SmartPick");

interface PickEntry {
	alias: string;
	name: string;
	score: number;
	details: string;
	comfort?: boolean;
	/** Parts of `score`: matchup win rate, team effect (allies and other enemies), personal bonus */
	counter: number;
	synergy: number;
	personal: number;
}

/**
 * How the suggestions are ranked (hold the key or the dial push to cycle):
 *   mix     — the full score: matchup + team effect + your own results (default)
 *   counter — the raw matchup win rate only, as the meta sees it
 *   comfort — champions you actually play first, then the rest
 */
type PickMode = "mix" | "counter" | "comfort";
const PICK_MODES: readonly PickMode[] = ["mix", "counter", "comfort"];
const MODE_LABEL: Record<PickMode, string> = { mix: "Mix", counter: "Counter", comfort: "Comfort" };

/** Re-rank already computed picks for a mode; no refetch, so switching is instant. */
function applyMode(picks: PickEntry[], mode: PickMode): PickEntry[] {
	if (mode === "counter") {
		// Show the matchup win rate itself so the displayed number matches the order
		return picks.map((p) => ({ ...p, score: p.counter })).sort((a, b) => b.score - a.score);
	}
	if (mode === "comfort") {
		// Each group keeps its score order; never an empty list when nothing is comfortable
		return [...picks.filter((p) => p.comfort), ...picks.filter((p) => !p.comfort)];
	}
	return picks;
}

interface SmartPickState {
	viewIndex: number;
	lastHash: string;
	/** Picks as scored, before the mode re-ranks them */
	basePicks: PickEntry[];
	lastPicks: PickEntry[];
	lastInfo: string;
	mode: PickMode;
}

type SmartPickSettings = {
	/** "auto" = detect from champ select assigned position */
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
	private cachedRole?: string;
	/** Tap vs hold on keys and the dial push */
	private hold = new HoldDetector((id) => this.longPress(id));

	override async onWillAppear(ev: WillAppearEvent<SmartPickSettings>): Promise<void> {
		if (!this.cachedRole) {
			const { role } = ev.payload.settings;
			if (role) {
				this.cachedRole = role;
			} else {
				this.cachedRole = await getPref("smartPickRole");
			}
		}

		this.startPolling();
		const roleLabel = (this.cachedRole && this.cachedRole !== "auto") ? this.cachedRole.toUpperCase() : "AUTO";
		if (ev.action.isDial()) {
			await ev.action.setFeedbackLayout("layouts/smart-pick.json");
			this.getState(ev.action.id);
			return ev.action.setFeedback({
				title: `Smart Pick · ${roleLabel}`,
				champ1_icon: "", champ1_name: "", champ1_wr: "",
				champ2_icon: "", champ2_name: "Waiting...", champ2_wr: "",
				champ3_icon: "", champ3_name: "", champ3_wr: "",
			});
		}
		return ev.action.setTitle(`Smart\n${roleLabel}`);
	}

	override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<SmartPickSettings>): Promise<void> {
		const { role } = ev.payload.settings;
		if (role !== undefined) this.cachedRole = role;
		await setPref("smartPickRole", this.cachedRole);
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
		this.getState(ev.action.id).lastHash = "";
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
		this.getState(ev.action.id).lastHash = "";
		await this.updateSmartPick();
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

		state.mode = PICK_MODES[(PICK_MODES.indexOf(state.mode) + 1) % PICK_MODES.length];
		state.viewIndex = 0;
		state.lastPicks = applyMode(state.basePicks, state.mode);

		if (a.isKey()) {
			// Name the mode for a moment, then show the new top pick
			await a.setTitle(`Mode\n${MODE_LABEL[state.mode]}`);
			setTimeout(() => {
				this.renderCurrent(a, state).catch((e) => logger.error(`renderCurrent error: ${e}`));
			}, 1500);
		} else {
			await this.renderCurrent(a, state);
		}
	}

	/** Draw the current ranking on a key (top pick) or a dial (three at a time). */
	private async renderCurrent(
		a: DialAction<SmartPickSettings> | KeyAction<SmartPickSettings>,
		state: SmartPickState,
	): Promise<void> {
		if (state.lastPicks.length === 0) return;
		if (a.isDial()) {
			await this.renderDialPick(a, state);
			return;
		}
		const best = state.lastPicks[0];
		const icon = await getChampionIcon(best.alias);
		if (icon) await a.setImage(icon);
		const star = best.comfort ? "★" : "";
		await a.setTitle(`${getTier(best.score)} ${star}${best.name}\n${best.score.toFixed(1)}%`);
	}

	override async onTouchTap(ev: TouchTapEvent<SmartPickSettings>): Promise<void> {
		this.getState(ev.action.id).lastHash = "";
		await this.updateSmartPick();
	}

	private getState(actionId: string): SmartPickState {
		let s = this.actionStates.get(actionId);
		if (!s) {
			s = { viewIndex: 0, lastHash: "", basePicks: [], lastPicks: [], lastInfo: "", mode: "mix" };
			this.actionStates.set(actionId, s);
		}
		return s;
	}

	private async renderDialPick(
		a: DialAction<SmartPickSettings> | KeyAction<SmartPickSettings>,
		state: SmartPickState,
	): Promise<void> {
		if (!a.isDial()) return;
		if (state.lastPicks.length === 0) return;

		const startIdx = state.viewIndex;
		const total = state.lastPicks.length;

		// Page indicator: "1-3 / 10"
		const endIdx = Math.min(startIdx + 3, total);
		const pageLabel = `${startIdx + 1}-${endIdx} / ${total}`;
		const modeTag = state.mode === "mix" ? "" : ` · ${MODE_LABEL[state.mode]}`;
		const titleStr = `${state.lastInfo}${modeTag}  ${pageLabel}`;

		// Resolve up to 3 visible picks
		const slots = await Promise.all(
			[0, 1, 2].map(async (col) => {
				const idx = startIdx + col;
				if (idx >= total) return { icon: "", name: "", wr: "" as string | { value: string; color: string } };
				const pick = state.lastPicks[idx];
				const wrColor = pick.score >= 54 ? "#2ECC71" : pick.score >= 50 ? "#F1C40F" : "#E74C3C";
				const icon = await getChampionIcon(pick.alias);
				const star = pick.comfort ? "★" : "";
				const maxLen = pick.comfort ? 8 : 9;
				const shortName = star + (pick.name.length > maxLen ? pick.name.slice(0, maxLen - 1) + "…" : pick.name);
				return {
					icon: icon ?? "",
					name: shortName,
					wr: { value: `${getTier(pick.score)} ${pick.score.toFixed(1)}%`, color: wrColor } as string | { value: string; color: string },
				};
			}),
		);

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
		const emptySlots = { champ1_icon: "", champ1_name: "", champ1_wr: "", champ2_icon: "", champ2_name: "", champ2_wr: "", champ3_icon: "", champ3_name: "", champ3_wr: "" };

		if (!lcuConnector.isConnected()) {
			for (const a of this.actions) {
				if (a.isDial()) {
					await a.setFeedback({ ...emptySlots, title: "Smart Pick", champ2_name: "Offline" });
				} else {
					await a.setImage(""); await a.setTitle("Smart\nOffline");
				}
			}
			return;
		}

		if (gameMode.isARAM()) {
			for (const a of this.actions) {
				if (a.isDial()) {
					await a.setFeedback({ ...emptySlots, title: "Smart Pick", champ2_name: "N/A in ARAM" });
				} else {
					await a.setImage(""); await a.setTitle("Pick\nN/A ARAM");
				}
			}
			return;
		}

		const phase = await lcuApi.getGameflowPhase();
		if (phase !== "ChampSelect") {
			for (const s of this.actionStates.values()) {
				s.lastHash = "";
				s.basePicks = [];
				s.lastPicks = [];
				s.mode = "mix"; // a new draft starts on the default ranking
			}
			const roleLabel = (this.cachedRole && this.cachedRole !== "auto") ? this.cachedRole.toUpperCase() : "AUTO";
			for (const a of this.actions) {
				if (a.isDial()) {
					await a.setFeedback({
						title: `Smart Pick · ${roleLabel}`,
						champ1_icon: "", champ1_name: "", champ1_wr: "",
						champ2_icon: "", champ2_name: "Waiting...", champ2_wr: "",
						champ3_icon: "", champ3_name: "", champ3_wr: "",
					});
				} else {
					await a.setImage("");
					await a.setTitle(`Smart\n${roleLabel}`);
				}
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

		// Ban phase: suggest bans (worst matchups for our hovered pick) instead of picks
		const inBanPhase = session.actions.flat().some(
			(act) => act.type === "ban" && act.isInProgress && !act.completed,
		);

		for (const a of this.actions) {
			const role = (this.cachedRole && this.cachedRole !== "auto" ? this.cachedRole : null)
				?? me?.assignedPosition
				?? "top";
			const lane = ChampionStats.toLolalyticsLane(role);
			const state = this.getState(a.id);
			if (inBanPhase) {
				await this.updateBanAdvice(a, session, lane, state);
			} else {
				await this.updatePicks(a, session, role, lane, state);
			}
		}
	}

	/**
	 * Ban Advisor — during the ban phase, suggest the champions to ban:
	 * the hardest counters to the champion we intend to play (pick intent).
	 * Reuses the counter data pipeline; shows OUR win rate vs each threat
	 * (lower = more dangerous = higher ban priority).
	 */
	private async updateBanAdvice(
		a: DialAction<SmartPickSettings> | KeyAction<SmartPickSettings>,
		session: NonNullable<Awaited<ReturnType<typeof lcuApi.getChampSelectSession>>>,
		lane: string,
		state: SmartPickState,
	): Promise<void> {
		const me = session.myTeam.find((p) => p.cellId === session.localPlayerCellId);
		const intentId = me && (me.championPickIntent || me.championId);

		if (!intentId || intentId <= 0) {
			if (a.isDial()) {
				await a.setFeedback({
					title: "BAN Advisor",
					champ1_icon: "", champ1_name: "", champ1_wr: "",
					champ2_icon: "", champ2_name: "Hover your pick", champ2_wr: "",
					champ3_icon: "", champ3_name: "", champ3_wr: "",
				});
			} else {
				await a.setTitle("Ban\nHover pick");
			}
			return;
		}

		const champ = dataDragon.getChampionByKey(String(intentId));
		if (!champ) return;
		const alias = ChampionStats.toLolalytics(champ.id);
		const unavailable = getUnavailableAliases(session);

		const hash = `ban:${intentId}:${lane}:${[...unavailable].sort().join(",")}`;
		if (hash === state.lastHash) return;

		try {
			// Ranked by what the ban gives back per game: how often the threat is your opponent x how much
			// it hurts. Ranking by lowest win rate alone proposed champions seen in ~0.1% of games.
			const threats = (await championStats.getBanThreats(alias, lane))
				.filter((t) => !unavailable.has(t.alias))
				.slice(0, 3);

			// Personal matchup memory: "!" when you have lost most of your games against it (3+ games)
			const enemyRecords = playerProfile.getEnemyRecordMap();
			const struggles = (threatName: string): string => {
				const key = dataDragon.getChampionByName(threatName)?.key;
				const rec = key ? enemyRecords.get(key) : undefined;
				return rec && rec.games >= 3 && rec.wins / rec.games <= 0.34 ? "!" : "";
			};

			state.lastHash = hash;

			if (threats.length === 0) {
				if (a.isDial()) {
					await a.setFeedback({
						title: `BAN · vs ${champ.name}`,
						champ1_icon: "", champ1_name: "", champ1_wr: "",
						champ2_icon: "", champ2_name: "No data", champ2_wr: "",
						champ3_icon: "", champ3_name: "", champ3_wr: "",
					});
				} else {
					await a.setTitle("Ban\nNo data");
				}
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
							wr: { value: `${t.winRateVs.toFixed(0)}%·${t.share.toFixed(1)}%${struggles(t.name)}`, color: wrColor } as string | { value: string; color: string },
						};
					}),
				);
				await a.setFeedback({
					title: `BAN · vs ${champ.name}`,
					champ1_icon: slots[0].icon, champ1_name: slots[0].name, champ1_wr: slots[0].wr,
					champ2_icon: slots[1].icon, champ2_name: slots[1].name, champ2_wr: slots[1].wr,
					champ3_icon: slots[2].icon, champ3_name: slots[2].name, champ3_wr: slots[2].wr,
				});
			} else {
				const top = threats[0];
				const icon = await getChampionIcon(top.alias);
				if (icon) await a.setImage(icon);
				await a.setTitle(`BAN ${top.name}\n${top.winRateVs.toFixed(0)}%·${top.share.toFixed(1)}%${struggles(top.name)}`);
			}
		} catch (e) {
			logger.error(`Ban advice error: ${e}`);
		}
	}

	private async updatePicks(
		a: DialAction<SmartPickSettings> | KeyAction<SmartPickSettings>,
		session: NonNullable<Awaited<ReturnType<typeof lcuApi.getChampSelectSession>>>,
		role: string,
		lane: string,
		state: SmartPickState,
	): Promise<void> {
		const roleLabel = role.toUpperCase();

		// Score against the lane opponent when one is identified, else rank the lane's best champions.
		// Averaging over every locked enemy instead rested on matchups with 1-30 games (Lulu top...).
		const shares = await championStats.getLaneShares();
		const enemyResult = findEnemyLaner(session, role, shares);
		// Everybody else already picked, for the team part of the score
		const others = (players: typeof session.myTeam, skip?: number) => guessLanes(
			players
				.filter((p) => p.championId > 0 && p.cellId !== skip)
				.map((p) => ({
					key: String(p.championId),
					lane: p.assignedPosition ? ChampionStats.toLolalyticsLane(p.assignedPosition) : undefined,
				})),
			lane,
			shares,
		);
		const allies = others(session.myTeam, session.localPlayerCellId);
		const enemies = others(session.theirTeam, enemyResult?.player.cellId);
		const enemyAliases = enemyResult ? [enemyResult.alias] : [];
		const titleFor = (isBlind: boolean): string => `${isBlind ? "Blind" : "Smart"} · ${roleLabel}`;
		let blind = !enemyResult;
		let titleStr = titleFor(blind);

		// Personal data (mastery + recent WR) — triggers background refresh when stale
		const personalBonuses = playerProfile.getBonusMap();

		const hash = `${blind ? `blind:${lane}` : "smart"}:${enemyAliases.join(",")}:${[...enemies, ...allies].map((p) => `${p.key}${p.lane}`).join(",")}:p${playerProfile.getVersion()}`;
		if (hash === state.lastHash) {
			if (a.isDial()) await this.renderDialPick(a, state);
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
			await a.setTitle(`Smart\nSearching...`);
		}

		try {
			// Combined score: counter WR vs enemy(ies) (or the lane's tier list win rate when blind)
			// + personal bonus; the team part is added below
			const personal = personalBonuses.size > 0 ? personalBonuses : undefined;
			const unavailable = getUnavailableAliases(session);
			const usable = (list: Awaited<ReturnType<typeof championStats.getBlindPicks>>) => playedInLane(
				list.filter((p) => !unavailable.has(p.alias)),
				lane,
				shares,
				(p) => dataDragon.getChampionByName(p.name)?.key,
			);
			let picks = blind ? [] : usable(await championStats.getBestOverallPick(enemyAliases, lane, personal));
			// Too few known matchups to fill the display: the lane tier list says more
			if (picks.length < 3) {
				blind = true;
				titleStr = titleFor(true);
				picks = usable(await championStats.getBlindPicks(lane, personal));
			}

			state.lastInfo = titleStr;
			state.lastHash = hash;
			if (picks.length > 0 && enemies.length + allies.length > 0) {
				// The first time this takes a few seconds: show the lane ranking meanwhile
				state.basePicks = picks;
				state.lastPicks = applyMode(picks, state.mode);
				state.viewIndex = 0;
				await this.renderCurrent(a, state);
				picks = await teamEffects.refine(picks, lane, enemies, allies);
				if (state.lastHash !== hash) return; // the draft moved on meanwhile
			}
			state.basePicks = picks;
			state.lastPicks = applyMode(picks, state.mode);
			logger.info(`${blind ? "Blind" : "Matchup"} picks for ${lane}: ${picks.length} (top ${picks.slice(0, 3).map((p) => `${p.name} ${p.score}`).join(", ")})`);
			prefetchChampionIcons(picks.slice(0, 9).map((p) => p.alias));

			if (picks.length === 0) {
				if (a.isDial()) {
					await a.setFeedback({
						title: titleStr,
						champ1_icon: "", champ1_name: "", champ1_wr: "",
						champ2_icon: "", champ2_name: "No data", champ2_wr: "",
						champ3_icon: "", champ3_name: "", champ3_wr: "",
					});
				} else {
					await a.setTitle(`Smart\nNo data`);
				}
			} else if (a.isDial()) {
				state.viewIndex = 0;
				await this.renderDialPick(a, state);
			} else {
				const best = state.lastPicks[0];
				const bestIcon = await getChampionIcon(best.alias);
				if (bestIcon) await a.setImage(bestIcon);
				const star = best.comfort ? "★" : "";
				await a.setTitle(`${getTier(best.score)} ${star}${best.name}\n${best.score.toFixed(1)}%`);
			}
		} catch (e) {
			logger.error(`Smart Pick error: ${e}`);
			if (a.isDial()) {
				await a.setFeedback({
					title: titleStr,
					champ1_icon: "", champ1_name: "", champ1_wr: "",
					champ2_icon: "", champ2_name: "Error", champ2_wr: "",
					champ3_icon: "", champ3_name: "", champ3_wr: "",
				});
			} else {
				await a.setTitle(`Smart\nError`);
			}
		}
	}
}

function getTier(wr: number): string {
	if (wr >= 54) return "[S]";
	if (wr >= 52) return "[A]";
	if (wr >= 50) return "[B]";
	return "[C]";
}

