import {
	action,
	DialRotateEvent,
	KeyDownEvent,
	SingletonAction,
	TouchTapEvent,
	WillAppearEvent,
	WillDisappearEvent,
} from "@elgato/streamdeck";
import streamDeck from "@elgato/streamdeck";
import { lcuConnector } from "../services/lcu-connector";
import { KEY, showKey, showText, textKey } from "../services/key-image";
import { playerProfile } from "../services/player-profile";
import { laneRecords } from "../services/lane-records";
import { numPref } from "../services/prefs";
import { gameMode } from "../services/game-mode";
import { brake, FREE_PHASES, lossesInARow, type CoachInsight } from "../services/insights";
import { openDial, showDial } from "../services/dial-image";

/** Colours of the insights (dial) to the ones of the keys. */
const KEY_COLOR: Record<string, string> = { "#2ECC71": KEY.good, "#E74C3C": KEY.bad, "#FF9F2E": KEY.caution, "#F1C40F": KEY.even };

const logger = streamDeck.logger.createScope("CoachInsights");


/**
 * Coach Insights action — what your own Summoner's Rift games show (League client, up to 300 kept):
 *
 *   TAKE A BREAK               — losses in a row, first while they last, never in a draft or a game
 *   LAST GAME, GOLD AT 15      — last game: gold against your lane opponent, farm against your average
 *   FORM, MOST PLAYED          — facts
 *   STRONG ON / WEAKER ON      — a champion against your other games
 *   AFTER A LOSS, GAME LENGTH  — same, only when chance does not explain it (see insights.ts)
 *   PATTERNS                   — nothing clear, and it says so
 *
 * Dial rotate / key press: cycle insights.
 */
@action({ UUID: "com.desstroct.lol-api.coach-insights" })
export class CoachInsights extends SingletonAction {
	private pollInterval: ReturnType<typeof setInterval> | null = null;
	private indexMap = new Map<string, number>();
	private lastDisplay = new Map<string, string>();

	override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
		this.startPolling();
		if (ev.action.isDial()) {
			openDial(ev.action);
			ev.action.setFeedbackLayout("layouts/canvas.json");
			return showDial(ev.action, "coach-insights", {
				title: "COACH",
				insight_label: "",
				insight_value: "Loading...",
				insight_detail: "",
				page_text: "",
			});
		}
		return showText(ev.action, "Coach\nLoading...");
	}

	override onWillDisappear(ev: WillDisappearEvent): void | Promise<void> {
		this.indexMap.delete(ev.action.id);
		this.lastDisplay.delete(ev.action.id);
		if (this.actions.length === 0) this.stopPolling();
	}

	override async onKeyDown(ev: KeyDownEvent): Promise<void> {
		this.cycle(ev.action.id, 1);
		await this.updateAll();
	}

	override async onDialRotate(ev: DialRotateEvent): Promise<void> {
		this.cycle(ev.action.id, ev.payload.ticks);
		await this.updateAll();
	}

	override async onTouchTap(ev: TouchTapEvent): Promise<void> {
		this.cycle(ev.action.id, 1);
		await this.updateAll();
	}

	private cycle(actionId: string, delta: number): void {
		const insights = this.list();
		if (insights.length === 0) return;
		const cur = this.indexMap.get(actionId) ?? 0;
		const next = ((cur + delta) % insights.length + insights.length) % insights.length;
		this.indexMap.set(actionId, next);
		this.lastDisplay.delete(actionId);
	}

	/** What the last game says first, then the longer view. */
	private list(): CoachInsight[] {
		const { puuid, games } = playerProfile.getGames();
		const version = playerProfile.getVersion();
		if (version !== this.readVersion && games.length > 0) {
			this.readVersion = version;
			laneRecords.update(puuid, games).catch((e) => logger.warn(`Lane records: ${e}`));
		}
		// In a draft or a game, "take a break" would read as leaving it; before the last game is listed, it may be a win
		const canStop = FREE_PHASES.has(gameMode.getPhase()) && !playerProfile.isWaitingForGame();
		const losses = lossesInARow(games, Date.now());
		const lane = laneRecords.insight(puuid, games);
		// A new game: back to the first page, where it is
		const news = `${games.at(-1)?.id}|${lane !== null}`;
		if (news !== this.lastNews) this.indexMap.clear();
		this.lastNews = news;
		return [
			...(losses >= numPref("tiltStreak") && canStop ? [brake(losses)] : []),
			...(lane ? [lane] : []),
			...playerProfile.getInsights(),
		];
	}

	private readVersion = -1;
	private lastNews = "";

	private startPolling(): void {
		if (this.pollInterval) return;
		this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`));
		this.pollInterval = setInterval(() => this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`)), 5000);
	}

	private stopPolling(): void {
		if (this.pollInterval) {
			clearInterval(this.pollInterval);
			this.pollInterval = null;
		}
	}

	private async updateAll(): Promise<void> {
		if (!lcuConnector.isConnected()) {
			for (const a of this.actions) {
				this.lastDisplay.set(a.id, "");
				if (a.isDial()) {
					await showDial(a, "coach-insights", { title: "COACH", insight_label: "", insight_value: "Offline", insight_detail: "", page_text: "" });
				} else {
					await showText(a, "Coach\nOffline");
				}
			}
			return;
		}

		const insights = this.list();

		if (insights.length === 0) {
			for (const a of this.actions) {
				this.lastDisplay.set(a.id, "");
				if (a.isDial()) {
					await showDial(a, "coach-insights", { title: "COACH", insight_label: "", insight_value: "Analyzing...", insight_detail: "Play more SR games", page_text: "" });
				} else {
					await showText(a, "Coach\n...");
				}
			}
			return;
		}

		for (const a of this.actions) {
			const idx = Math.min(this.indexMap.get(a.id) ?? 0, insights.length - 1);
			const ins: CoachInsight = insights[idx];
			const displayKey = `${idx}/${insights.length}|${ins.label}|${ins.value}|${ins.detail}`;
			if (this.lastDisplay.get(a.id) === displayKey) continue;
			this.lastDisplay.set(a.id, displayKey);

			if (a.isDial()) {
				await showDial(a, "coach-insights", {
					title: "COACH",
					insight_label: ins.label,
					insight_value: { value: ins.value, color: ins.color },
					insight_detail: ins.detail,
					page_text: `${idx + 1}/${insights.length}`,
				});
			} else {
				await showKey(a, textKey({ ...ins.key, color: KEY_COLOR[ins.color] ?? KEY.quiet }));
			}
		}
	}
}
