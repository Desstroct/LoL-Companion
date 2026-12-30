import {
	action,
	type DialDownEvent,
	type DialRotateEvent,
	type DialUpEvent,
	type KeyDownEvent,
	type KeyUpEvent,
	SingletonAction,
	type TouchTapEvent,
	type WillAppearEvent,
	type WillDisappearEvent,
} from "@elgato/streamdeck";
import streamDeck from "@elgato/streamdeck";
import { dataRefresh, type DataStatus } from "../services/data-refresh";
import { HoldDetector } from "../services/hold";
import { openDial, showDial } from "../services/dial-image";

const logger = streamDeck.logger.createScope("DataStatusAction");

const COLORS = { ok: "#2ECC71", warn: "#E67E22", error: "#E74C3C", unknown: "#888888" } as const;
const CHECK_EVERY_MS = 60 * 60 * 1000;
/** A problem is looked at again sooner: it is often a short outage */
const RECHECK_MS = 5 * 60 * 1000;

/** What to show, in two lines and a colour. */
export function summarize(s: DataStatus, busy: boolean): { main: string; sub: string; color: string; percent: number } {
	const color = COLORS[s.level];
	const main = s.patch ?? "...";
	if (s.job) {
		const { label, done, total } = s.job;
		return { main: total > 0 ? `${Math.round((done / total) * 100)}%` : main, sub: label, color: "#3498DB", percent: total > 0 ? (done / total) * 100 : 0 };
	}
	if (s.level === "unknown") return { main, sub: busy ? "After game" : "Checking", color, percent: 0 };
	const bad = s.checks.filter((c) => c.level === s.level);
	const sub = s.level === "ok" ? "Data OK" : bad.length === 1 ? `${bad[0].name}` : `${bad.length} ${s.level === "error" ? "problems" : "to watch"}`;
	return { main, sub, color, percent: 100 };
}

/**
 * Data Status: can the advice be trusted today?
 *
 * Green = current patch, everything checked. Orange = usable, but from the last 30 days. Red = a
 * source is down or answers nonsense.
 *
 * Tap = prepare a session, hold = download everything again, rotate = one line per source.
 */
@action({ UUID: "com.desstroct.lol-api.data-status" })
export class DataStatusAction extends SingletonAction {
	private timer: ReturnType<typeof setInterval> | null = null;
	private lineOf = new Map<string, number>();
	private shown = new Map<string, string>();
	private hold = new HoldDetector((id) => this.run(id, true));

	override async onWillAppear(ev: WillAppearEvent): Promise<void> {
		openDial(ev.action);
		if (ev.action.isDial()) await ev.action.setFeedbackLayout("layouts/canvas.json");
		this.shown.delete(ev.action.id);
		this.timer ??= setInterval(() => void this.tick(), 1000);
		await this.tick();
	}

	override onWillDisappear(ev: WillDisappearEvent): void {
		this.hold.cancel(ev.action.id);
		this.lineOf.delete(ev.action.id);
		if (this.actions.length === 0 && this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	override onKeyDown(ev: KeyDownEvent): void { this.hold.down(ev.action.id); }
	override onKeyUp(ev: KeyUpEvent): void { if (this.hold.up(ev.action.id)) this.run(ev.action.id, false); }
	override onDialDown(ev: DialDownEvent): void { this.hold.down(ev.action.id); }
	override onDialUp(ev: DialUpEvent): void { if (this.hold.up(ev.action.id)) this.run(ev.action.id, false); }
	override onTouchTap(ev: TouchTapEvent): void { this.run(ev.action.id, false); }

	override async onDialRotate(ev: DialRotateEvent): Promise<void> {
		this.lineOf.set(ev.action.id, (this.lineOf.get(ev.action.id) ?? 0) + ev.payload.ticks);
		await this.render();
	}

	private run(id: string, all: boolean): void {
		const a = this.actions.find((x) => x.id === id);
		if (dataRefresh.get().job) return;
		if (dataRefresh.isBusy()) {
			void a?.showAlert(); // never during a draft or a game
			return;
		}
		dataRefresh.prepare(all)
			.then((ok) => (a?.isKey() ? (ok ? a.showOk() : a.showAlert()) : undefined))
			.catch((e) => logger.error(`Preparation failed: ${e}`));
	}

	private async tick(): Promise<void> {
		try {
			const s = dataRefresh.get();
			const every = s.level === "error" || s.level === "unknown" ? RECHECK_MS : CHECK_EVERY_MS;
			if (!s.job && !dataRefresh.isBusy() && Date.now() - s.checkedAt >= every) {
				dataRefresh.check().catch((e) => logger.error(`Check failed: ${e}`));
			}
			await this.render();
		} catch (e) {
			logger.error(`Data Status error: ${e}`);
		}
	}

	private async render(): Promise<void> {
		const s = dataRefresh.get();
		const v = summarize(s, dataRefresh.isBusy());
		const age = s.checkedAt > 0 ? `Checked ${Math.floor((Date.now() - s.checkedAt) / 60_000)} min ago` : "";
		const lines = [
			{ text: s.last || age, color: "#CCCCCC" },
			...s.checks.map((c) => ({ text: `${c.name}: ${c.text}`, color: COLORS[c.level] as string })),
		];
		for (const a of this.actions) {
			const n = lines.length;
			const line = lines[(((this.lineOf.get(a.id) ?? 0) % n) + n) % n];
			const hash = JSON.stringify([v, a.isDial() ? line : null]);
			if (this.shown.get(a.id) === hash) continue;
			this.shown.set(a.id, hash);
			if (a.isDial()) {
				await showDial(a, "data-status", {
					title: "DATA",
					patch: { value: v.main, color: v.color },
					status: { value: v.sub, color: v.color },
					detail: { value: line.text, color: line.color },
					bar: { value: Math.round(v.percent), bar_fill_c: v.color },
				});
			} else {
				await a.setTitle("");
				await a.setImage(composeKey(v));
			}
		}
	}
}

export function composeKey(v: { main: string; sub: string; color: string; percent: number }): string {
	const text = (y: number, size: number, fill: string, t: string): string =>
		`<text x="72" y="${y}" font-size="${size}" font-weight="700" text-anchor="middle" font-family="sans-serif" fill="${fill}">${t}</text>`;
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144">
		<rect width="144" height="144" fill="#0A1428"/>
		<rect x="4" y="4" width="136" height="136" rx="12" fill="none" stroke="${v.color}" stroke-width="5"/>
		${text(32, 17, "#AAAAAA", "DATA")}
		${text(78, 38, "#FFFFFF", v.main)}
		${text(107, 20, v.color, v.sub)}
		<rect x="20" y="119" width="104" height="8" rx="4" fill="#222C40"/>
		<rect x="20" y="119" width="${Math.round(1.04 * v.percent)}" height="8" rx="4" fill="${v.color}"/>
	</svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}
