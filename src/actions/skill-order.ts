import {
	action,
	DialRotateEvent,
	DialUpEvent,
	KeyDownEvent,
	SingletonAction,
	TouchTapEvent,
	WillAppearEvent,
	WillDisappearEvent,
	type DialAction,
	type KeyAction,
} from "@elgato/streamdeck";
import streamDeck from "@elgato/streamdeck";
import { lcuConnector } from "../services/lcu-connector";
import { KEY, showKey, showText, textKey } from "../services/key-image";
import { lcuApi } from "../services/lcu-api";
import { gameMode } from "../services/game-mode";
import { gameClient } from "../services/game-client";
import { dataDragon } from "../services/data-dragon";
import { ChampionStats, championStats } from "../services/champion-stats";
import { buildExtras } from "../services/build-extras";
import { getSkillOrder } from "../services/skill-data";
import { staleTag } from "../services/static-data";
import { decideLane, toLane, LaneLog } from "../services/my-lane";
import { openDial, showDial } from "../services/dial-image";

const logger = streamDeck.logger.createScope("SkillOrder");

// ─── Types (previously from lolalytics-build.ts, inlined since SSR source is blocked) ───

interface SkillPriorityData {
	/** e.g. "QEW" */
	order: string;
	winRate: number;
	pickRate: number;
	games: number;
	source: "most_common" | "highest_wr";
	/** Comes from the static table (old patch), not from live data */
	fromTable?: boolean;
}

interface SkillOrderData {
	/** 15-digit sequence, each digit = skill (1=Q, 2=W, 3=E, 4=R) */
	sequence: number;
	winRate: number;
	pickRate: number;
	games: number;
	source: "most_common" | "highest_wr";
}

// Skill digit → letter
const SKILL_LETTER = ["", "Q", "W", "E", "R"];

// Skill colors for SVG rendering
const SKILL_COLORS: Record<string, string> = {
	Q: "#3498DB", // Blue
	W: "#2ECC71", // Green
	E: "#E67E22", // Orange
	R: "#E74C3C", // Red
};

const GOLD = "#C89B3C";
const DARK_BLUE = "#0A1428";

interface SkillOrderState {
	lastChampKey: string;
	lastLane: string;
	/** Skill max priority data (e.g., "QEW") */
	priority: SkillPriorityData[];
	/** Full 15-level skill order */
	fullOrder: SkillOrderData[];
	/** 0 = most common, 1 = highest WR */
	selectedIndex: number;
	/** Whether showing full level-by-level order (true) or just priority (false) */
	detailView: boolean;
	/** Current champion level from Live Client API (0 = not in game) */
	currentLevel: number;
	/** Skill to take now, null outside a game */
	nextSkill: string | null;
}

type SkillOrderSettings = {
	/** Used when the client gives no role; "auto" = none */
	role?: string;
};

/**
 * Skill Order action — displays the recommended skill max order and
 * level-by-level skill sequence during champion select.
 *
 * Key: shows "Q > E > W" style priority, press to toggle detail view
 * Dial:
 *   - Rotate: switch between Most Common and Highest WR
 *   - Press: toggle priority vs full order
 *   - Touch: refresh
 */
/**
 * The skill to take now: the first point of the order the player does not have yet, read from the real skill
 * levels. The champion level alone is late by one: it goes up before the point is spent. Null once all 15 are taken.
 */
export function nextSkill(sequence: string, { level, abilities }: { level: number; abilities?: Partial<Record<string, { abilityLevel: number }>> }): string | null {
	const letters = [...sequence].map((d) => SKILL_LETTER[parseInt(d)]);
	if (!abilities || letters.some((l) => typeof abilities[l]?.abilityLevel !== "number")) return letters[level] ?? null;
	const wanted: Record<string, number> = {};
	for (const l of letters) {
		wanted[l] = (wanted[l] ?? 0) + 1;
		if (wanted[l] > abilities[l]!.abilityLevel) return l;
	}
	return null;
}

@action({ UUID: "com.desstroct.lol-api.skill-order" })
export class SkillOrder extends SingletonAction<SkillOrderSettings> {
	private pollInterval: ReturnType<typeof setInterval> | null = null;
	private actionStates = new Map<string, SkillOrderState>();
	private pollCount = 0;
	private laneLog = new LaneLog((line) => logger.info(line));

	override onWillAppear(ev: WillAppearEvent<SkillOrderSettings>): void | Promise<void> {
		this.startPolling();
		if (ev.action.isDial()) {
			openDial(ev.action);
			ev.action.setFeedbackLayout("layouts/canvas.json");
			return showDial(ev.action, "skill-order", {
				title: "Skill Order",
				skill_order: "Waiting...",
				skill_info: "",
				wr_bar: { value: 0 },
			});
		}
		return showText(ev.action, "Skill\nOrder");
	}

	override onWillDisappear(ev: WillDisappearEvent<SkillOrderSettings>): void | Promise<void> {
		this.actionStates.delete(ev.action.id);
		if (this.actions.length === 0) this.stopPolling();
	}

	override async onKeyDown(ev: KeyDownEvent<SkillOrderSettings>): Promise<void> {
		const state = this.getState(ev.action.id);
		state.detailView = !state.detailView;
		await this.renderAction(ev.action, state);
	}

	override async onDialRotate(ev: DialRotateEvent<SkillOrderSettings>): Promise<void> {
		const state = this.getState(ev.action.id);
		const maxIdx = Math.max(0, state.priority.length - 1);
		state.selectedIndex = Math.max(0, Math.min(maxIdx, state.selectedIndex + (ev.payload.ticks > 0 ? 1 : -1)));
		await this.renderAction(ev.action, state);
	}

	override async onDialUp(ev: DialUpEvent<SkillOrderSettings>): Promise<void> {
		const state = this.getState(ev.action.id);
		state.detailView = !state.detailView;
		await this.renderAction(ev.action, state);
	}

	override async onTouchTap(ev: TouchTapEvent<SkillOrderSettings>): Promise<void> {
		const state = this.getState(ev.action.id);
		// Force refresh: clear champion so it re-fetches
		state.lastChampKey = "";
		await this.updateState();
	}

	private getState(actionId: string): SkillOrderState {
		let s = this.actionStates.get(actionId);
		if (!s) {
			s = {
				lastChampKey: "",
				lastLane: "",
				priority: [],
				fullOrder: [],
				selectedIndex: 0,
				detailView: false,
				currentLevel: 0,
				nextSkill: null,
			};
			this.actionStates.set(actionId, s);
		}
		return s;
	}

	private startPolling(): void {
		if (this.pollInterval) return;
		this.updateState().catch((e) => logger.error(`updateState error: ${e}`));
		this.pollInterval = setInterval(
			() => this.updateState().catch((e) => logger.error(`updateState error: ${e}`)),
			3000,
		);
	}

	private stopPolling(): void {
		if (this.pollInterval) {
			clearInterval(this.pollInterval);
			this.pollInterval = null;
		}
	}

	// ── State update ──

	private async updateState(): Promise<void> {
		if (this.actions.length === 0) return;

		const phase = lcuConnector.isConnected() ? await lcuApi.getGameflowPhase() : null;

		// Keep skill order visible during loading screen and in-game so players
		// can reference it. Only reset when back in lobby/menus.
		// Fall back to Live Client when LCU drops mid-game so the display isn't cleared.
		const inGamePhases = ["ChampSelect", "GameStart", "InProgress", "WaitingForStats", "Reconnect"];
		let keepData = phase !== null && inGamePhases.includes(phase);
		if (!keepData && phase === null) {
			try { keepData = await gameClient.isInGame(); } catch { /* Live Client unavailable */ }
		}

		if (phase !== "ChampSelect") {
			if (!keepData) {
				// Back in lobby/menus — clear state
				this.laneLog.clear();
				for (const a of this.actions) {
					const state = this.getState(a.id);
					if (state.lastChampKey) {
						state.lastChampKey = "";
						state.priority = [];
						state.fullOrder = [];
						state.selectedIndex = 0;
						state.currentLevel = 0;
						state.nextSkill = null;
						if (a.isDial()) {
							await showDial(a, "skill-order", {
								title: "Skill Order",
								skill_order: "Waiting...",
								skill_info: "",
								wr_bar: { value: 0 },
							});
						} else {
							await showText(a, "Skill\nOrder");
						}
					}
				}
			} else {
				// In-game: poll current level to highlight next skill to take
				try {
					const activePlayer = await gameClient.getActivePlayer();
					if (activePlayer) {
						for (const a of this.actions) {
							const state = this.getState(a.id);
							const order = state.fullOrder[state.selectedIndex];
							const next = order ? nextSkill(String(order.sequence), activePlayer) : null;
							if (order && (activePlayer.level !== state.currentLevel || next !== state.nextSkill)) {
								state.currentLevel = activePlayer.level;
								state.nextSkill = next;
								await this.renderAction(a, state);
							}
						}
					}
				} catch { /* Live Client not available yet */ }
			}
			return;
		}

		const session = await lcuApi.getChampSelectSession();
		if (!session) return;

		const localCell = session.localPlayerCellId;
		const me = session.myTeam.find((p) => p.cellId === localCell);
		if (!me || me.championId <= 0) return;

		const champKey = String(me.championId);
		const champ = dataDragon.getChampionByKey(champKey);
		if (!champ) return;

		const aram = gameMode.isARAM();
		// Without a role from the client, the champion can tell its lane
		const poll = ++this.pollCount;
		const shares = aram || toLane(me.assignedPosition) ? undefined : (await championStats.getLaneShares()).get(champKey);
		if (poll !== this.pollCount) return; // a newer poll, with a newer draft, goes on from here

		for (const a of this.actions) {
			const s = (await a.getSettings()) as SkillOrderSettings;
			const state = this.getState(a.id);

			const alias = ChampionStats.toLolalytics(champ.id);
			const mine = aram ? null : decideLane({ assigned: me.assignedPosition, setting: s.role, shares });
			if (!aram) this.laneLog.note(a.id, mine);
			const lane = aram ? await championStats.getAramLane(alias) : mine?.lane ?? null;
			if (!lane) {
				state.lastChampKey = champKey;
				state.lastLane = "";
				state.priority = [];
				state.fullOrder = [];
				const message = aram ? "No data" : "Set role";
				if (a.isDial()) {
					await showDial(a, "skill-order", { title: champ.name, skill_order: message, skill_info: aram ? "" : "No role given", wr_bar: { value: 0 } });
				} else {
					await showText(a, `${champ.name}\n${message}`);
				}
				continue;
			}
			if (champKey === state.lastChampKey && lane === state.lastLane && state.priority.length > 0) continue;

			// New champion or first time
			state.lastChampKey = champKey;
			state.lastLane = lane;
			state.selectedIndex = 0;
			state.priority = [];
			state.fullOrder = [];
			state.detailView = false;

			// Show loading
			if (a.isDial()) {
				await showDial(a, "skill-order", {
					title: champ.name,
					skill_order: "Loading...",
					skill_info: "",
					wr_bar: { value: 0 },
				});
			} else {
				await showText(a, `${champ.name}\nLoading...`);
			}

			// Current patch and lane first
			const live = (await buildExtras.get(alias, lane))?.skills ?? [];
			if (state.lastChampKey !== champKey || state.lastLane !== lane) continue; // changed meanwhile
			if (live.length > 0) {
				state.priority = live;
				state.fullOrder = live;
				logger.info(`Skill order for ${champ.name} ${lane}: ${live.map((o) => `${o.order} ${o.winRate}% (${o.games} games)`).join(", ")}`);
				await this.renderAction(a, state);
				continue;
			}

			// No live data: static table, labelled with its patch when it is old
			const skillEntry = getSkillOrder(champ.id);
			if (!skillEntry) {
				logger.warn(`No skill data for ${champ.name} (${champ.id})`);
				if (a.isDial()) {
					await showDial(a, "skill-order", {
						title: champ.name,
						skill_order: "No data",
						skill_info: "",
						wr_bar: { value: 0 },
					});
				} else {
					await showKey(a, textKey({ head: "SKILLS", main: "NO DATA", sub: champ.name, color: KEY.quiet }));
				}
				continue;
			}

			// Convert static entry into SkillPriorityData + SkillOrderData
			state.priority = [{
				order: skillEntry.order,
				winRate: skillEntry.wr,
				pickRate: 0,
				games: 0,
				source: "most_common" as const,
				fromTable: true,
			}];
			state.fullOrder = [{
				sequence: skillEntry.packed,
				winRate: skillEntry.wr,
				pickRate: 0,
				games: 0,
				source: "most_common" as const,
			}];
			logger.info(`Skill order for ${champ.name} ${lane}: ${skillEntry.order} (static table)`);

			await this.renderAction(a, state);
		}
	}

	// ── Rendering ──

	private async renderAction(
		a: DialAction<SkillOrderSettings> | KeyAction<SkillOrderSettings>,
		state: SkillOrderState,
	): Promise<void> {
		const champ = state.lastChampKey ? dataDragon.getChampionByKey(state.lastChampKey) : null;
		const champName = champ?.name ?? "?";
		const prio = state.priority[state.selectedIndex];

		if (!prio) {
			if (a.isDial()) {
				await showDial(a, "skill-order", {
					title: champName,
					skill_order: "No data",
					skill_info: "",
					wr_bar: { value: 0 },
				});
			} else {
				await showText(a, `${champName}\nNo skill data`);
			}
			return;
		}

		const label = prio.source === "highest_wr" ? "Best WR" : "Popular";
		const orderStr = prio.order.split("").join(" > "); // "QEW" → "Q > E > W"
		const gamesStr = prio.games >= 1000 ? `${(prio.games / 1000).toFixed(1)}k` : `${prio.games}`;
		const barColor = prio.winRate >= 54 ? "#2ECC71" : prio.winRate >= 50 ? "#F1C40F" : "#E74C3C";

		// Build info line — omit pick rate / games if unavailable (static data)
		const infoParts: string[] = [];
		if (prio.winRate > 0) infoParts.push(`${prio.winRate}% WR`);
		if (prio.pickRate > 0) infoParts.push(`${prio.pickRate}% PR`);
		if (prio.games > 0) infoParts.push(gamesStr);
		// Static data several patches behind is labelled with its patch, not shown as current
		const stale = prio.fromTable ? staleTag(dataDragon.getVersion()) : null;
		if (stale) infoParts.push(stale);
		const infoStr = infoParts.length > 0 ? infoParts.join(" · ") : "Lolalytics";

		if (a.isDial()) {
			const shortChamp = champName.length > 10 ? champName.slice(0, 9) + "…" : champName;
			await showDial(a, "skill-order", {
				title: `${shortChamp} · ${label}`,
				skill_order: state.detailView ? this.formatFullOrder(state) : orderStr,
				skill_info: infoStr,
				wr_bar: { value: prio.winRate > 0 ? prio.winRate : 50, bar_fill_c: barColor },
			});
		} else {
			const orderData = state.fullOrder[state.selectedIndex] ?? null;
			if (state.detailView && orderData) return showKey(a, this.composeGrid(orderData, state.currentLevel));
			const order = prio.order.split("").join(" ");
			await showKey(a, state.nextSkill
				? textKey({ head: "NEXT", main: state.nextSkill, sub: "", letters: prio.order.split(""), color: KEY.even })
				: textKey({ head: stale ? "OLD DATA" : "MAX ORDER", main: order, sub: stale ?? (prio.winRate > 0 ? `${prio.winRate.toFixed(0)}% WR` : ""), color: stale ? KEY.caution : KEY.quiet }));
		}
	}

	/**
	 * Format the full 15-level skill order for dial display.
	 * e.g., "Q W E Q Q R Q E Q E R E W W W"
	 */
	private formatFullOrder(state: SkillOrderState): string {
		const order = state.fullOrder[state.selectedIndex];
		if (!order) return "N/A";
		const digits = String(order.sequence);
		return digits
			.split("")
			.map((d) => SKILL_LETTER[parseInt(d)] || "?")
			.join(" ");
	}

	/** The level-by-level grid, on a key press. */
	private composeGrid(fullOrder: SkillOrderData, currentLevel = 0): string {
		const S = 144;
		const cr = 14;

		let content: string;
		{
			// Detail view: level-by-level grid
			const digits = String(fullOrder.sequence).split("");
			const cellW = 9;
			const cellH = 14;
			const startX = 4;
			const startY = 24;
			const rowGap = 2;
			const colGap = 0;

			let grid = "";
			const skillRows = ["Q", "W", "E", "R"];

			// Header: level numbers 1-15
			for (let lvl = 0; lvl < 15; lvl++) {
				const x = startX + lvl * (cellW + colGap) + cellW / 2;
				grid += `<text x="${x}" y="${startY - 4}" font-size="7" fill="#888" text-anchor="middle" font-family="sans-serif">${lvl + 1}</text>`;
			}

			for (let row = 0; row < 4; row++) {
				const skill = skillRows[row];
				const y = startY + row * (cellH + rowGap);
				const color = SKILL_COLORS[skill] ?? "#FFF";

				// Skill label
				grid += `<text x="${startX - 1}" y="${y + cellH - 3}" font-size="10" fill="${color}" font-weight="bold" text-anchor="end" font-family="sans-serif">${skill}</text>`;

				for (let lvl = 0; lvl < digits.length && lvl < 15; lvl++) {
					const skillAtLevel = SKILL_LETTER[parseInt(digits[lvl])];
					const x = startX + lvl * (cellW + colGap);
					const isActive = skillAtLevel === skill;

					if (isActive) {
						grid += `<rect x="${x}" y="${y}" width="${cellW}" height="${cellH}" rx="2" fill="${color}" opacity="0.85"/>`;
						grid += `<text x="${x + cellW / 2}" y="${y + cellH - 3}" font-size="8" fill="#FFF" text-anchor="middle" font-weight="bold" font-family="sans-serif">●</text>`;
					} else {
						grid += `<rect x="${x}" y="${y}" width="${cellW}" height="${cellH}" rx="2" fill="#1a1a2e" stroke="#333" stroke-width="0.5"/>`;
					}
				}
			}

			// Highlight next skill column
			if (currentLevel > 0 && currentLevel < 15) {
				const nextX = startX + currentLevel * (cellW + colGap);
				grid += `<rect x="${nextX}" y="${startY - 8}" width="${cellW}" height="${4 * (cellH + rowGap) + 6}" rx="1" fill="#FFD700" opacity="0.18"/>`;
				grid += `<line x1="${nextX}" y1="${startY - 8}" x2="${nextX + cellW}" y2="${startY - 8}" stroke="#FFD700" stroke-width="1.5" opacity="0.7"/>`;
			}

			// Win rate at bottom
			const nextSkillLabel = currentLevel > 0 && currentLevel < 15
				? `Lv${currentLevel} → ${SKILL_LETTER[parseInt(digits[currentLevel])] ?? "?"}`
				: fullOrder.winRate > 0 ? `${fullOrder.winRate}% WR` : "";
			grid += `<text x="${S / 2}" y="${startY + 4 * (cellH + rowGap) + 16}" font-size="11" fill="${GOLD}" text-anchor="middle" font-family="sans-serif">${nextSkillLabel}</text>`;

			content = grid;
		}

		const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}">
			<rect width="${S}" height="${S}" rx="${cr}" fill="${DARK_BLUE}"/>
			<rect x="3" y="3" width="${S - 6}" height="${S - 6}" rx="${cr - 1}" fill="none" stroke="${GOLD}" stroke-width="1.5" opacity="0.4"/>
			${content}
		</svg>`;

		const b64 = Buffer.from(svg).toString("base64");
		return `data:image/svg+xml;base64,${b64}`;
	}


}
