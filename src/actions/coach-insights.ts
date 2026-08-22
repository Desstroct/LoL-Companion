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
import { playerProfile, type CoachInsight } from "../services/player-profile";

const logger = streamDeck.logger.createScope("CoachInsights");

/**
 * Coach Insights action — personal performance analysis from your own
 * match history (LCU, last 60 SR games):
 *
 *   FORM          — last 10 record vs overall WR
 *   BEST CHAMP    — highest personal WR (min 3 games)
 *   STRUGGLING ON — champion dragging you down
 *   AFTER A LOSS  — your measured tilt factor
 *   GAME LENGTH   — do you win short or long games?
 *   BEST HOURS    — when you actually win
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
			ev.action.setFeedbackLayout("layouts/coach-insights.json");
			return ev.action.setFeedback({
				title: "COACH",
				insight_label: "",
				insight_value: "Loading...",
				insight_detail: "",
				page_text: "",
			});
		}
		return ev.action.setTitle("Coach\nLoading...");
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
		const insights = playerProfile.getInsights();
		if (insights.length === 0) return;
		const cur = this.indexMap.get(actionId) ?? 0;
		const next = ((cur + delta) % insights.length + insights.length) % insights.length;
		this.indexMap.set(actionId, next);
		this.lastDisplay.delete(actionId);
	}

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
					await a.setFeedback({ title: "COACH", insight_label: "", insight_value: "Offline", insight_detail: "", page_text: "" });
				} else {
					await a.setImage(""); await a.setTitle("Coach\nOffline");
				}
			}
			return;
		}

		const insights = playerProfile.getInsights();

		if (insights.length === 0) {
			for (const a of this.actions) {
				this.lastDisplay.set(a.id, "");
				if (a.isDial()) {
					await a.setFeedback({ title: "COACH", insight_label: "", insight_value: "Analyzing...", insight_detail: "Play more SR games", page_text: "" });
				} else {
					await a.setImage(""); await a.setTitle("Coach\n...");
				}
			}
			return;
		}

		for (const a of this.actions) {
			const idx = Math.min(this.indexMap.get(a.id) ?? 0, insights.length - 1);
			const ins: CoachInsight = insights[idx];
			const displayKey = `${idx}|${ins.label}|${ins.value}|${ins.detail}`;
			if (this.lastDisplay.get(a.id) === displayKey) continue;
			this.lastDisplay.set(a.id, displayKey);

			if (a.isDial()) {
				await a.setFeedback({
					title: "COACH",
					insight_label: ins.label,
					insight_value: { value: ins.value, color: ins.color },
					insight_detail: ins.detail,
					page_text: `${idx + 1}/${insights.length}`,
				});
			} else {
				await a.setImage("");
				await a.setTitle(`${ins.label}\n${ins.value}`);
			}
		}
	}
}
