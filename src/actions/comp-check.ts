import {
	action,
	SingletonAction,
	WillAppearEvent,
	WillDisappearEvent,
} from "@elgato/streamdeck";
import streamDeck from "@elgato/streamdeck";
import { lcuConnector } from "../services/lcu-connector";
import { lcuApi } from "../services/lcu-api";
import { gameClient } from "../services/game-client";
import { dataDragon } from "../services/data-dragon";
import { championStats, type TeamProfile } from "../services/champion-stats";
import { readEnemyNeeds } from "../services/enemy-needs";
import { needAdvice, type DetectedNeed } from "../services/situational";

const logger = streamDeck.logger.createScope("CompCheck");

const GREEN = "#2ECC71";
const RED = "#E74C3C";
const YELLOW = "#F1C40F";
const GRAY = "#AAAAAA";

/**
 * Comp Check action — live team composition analysis.
 *
 * Champ select (LCU): analyzes both drafts as picks lock in.
 * In game (Live Client): analyzes final comps for itemization advice.
 *
 * Shows AP/AD damage split of each team, frontline presence, and one
 * actionable advice line ("Stack armor", "No frontline", ...). In game, what
 * the enemy team calls for comes first, with the names behind it
 * ("Anti-heal: Soraka, Aatrox").
 */
@action({ UUID: "com.desstroct.lol-api.comp-check" })
export class CompCheck extends SingletonAction {
	private pollInterval: ReturnType<typeof setInterval> | null = null;
	private lastDisplay = new Map<string, string>();

	override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
		this.startPolling();
		if (ev.action.isDial()) {
			ev.action.setFeedbackLayout("layouts/comp-check.json");
			return ev.action.setFeedback({
				title: "COMP CHECK",
				ally_text: "Waiting...",
				enemy_text: "",
				advice_text: "",
				dmg_bar: { value: 50 },
			});
		}
		return ev.action.setTitle("Comp\nCheck");
	}

	override onWillDisappear(ev: WillDisappearEvent): void | Promise<void> {
		this.lastDisplay.delete(ev.action.id);
		if (this.actions.length === 0) this.stopPolling();
	}

	private startPolling(): void {
		if (this.pollInterval) return;
		this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`));
		this.pollInterval = setInterval(() => this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`)), 3000);
	}

	private stopPolling(): void {
		if (this.pollInterval) {
			clearInterval(this.pollInterval);
			this.pollInterval = null;
		}
	}

	private async showSimple(msg: string): Promise<void> {
		for (const a of this.actions) {
			this.lastDisplay.set(a.id, "");
			if (a.isDial()) {
				await a.setFeedback({
					title: "COMP CHECK",
					ally_text: msg,
					enemy_text: "",
					advice_text: "",
					dmg_bar: { value: 50 },
				});
			} else {
				await a.setImage("");
				await a.setTitle(`Comp\n${msg}`);
			}
		}
	}

	private async updateAll(): Promise<void> {
		// ── In game: Live Client comps (full info, itemization advice) ──
		const allData = await gameClient.getAllData();
		if (allData && allData.allPlayers.length > 0) {
			const me = gameClient.findMe(allData);
			if (!me) return this.showSimple("?");
			const toKeys = (players: typeof allData.allPlayers) =>
				players
					.map((p) => dataDragon.getChampionByName(p.championName)?.key)
					.filter((k): k is string => k != null);
			const allyKeys = toKeys(allData.allPlayers.filter((p) => p.team === me.team));
			const enemyKeys = toKeys(allData.allPlayers.filter((p) => p.team !== me.team));
			const needs = readEnemyNeeds(allData.allPlayers.filter((p) => p.team !== me.team));
			return this.render(allyKeys, enemyKeys, needs[0]);
		}

		// ── Champ select: LCU draft ──
		if (!lcuConnector.isConnected()) return this.showSimple("Offline");
		const phase = await lcuApi.getGameflowPhase();
		if (phase !== "ChampSelect") return this.showSimple("Waiting...");

		const session = await lcuApi.getChampSelectSession();
		if (!session) return;

		const pickedKeys = (players: { championId: number; championPickIntent?: number }[]) =>
			players
				.map((p) => p.championId || p.championPickIntent || 0)
				.filter((id) => id > 0)
				.map(String);

		return this.render(pickedKeys(session.myTeam), pickedKeys(session.theirTeam));
	}

	private async render(allyKeys: string[], enemyKeys: string[], need?: DetectedNeed): Promise<void> {
		if (allyKeys.length === 0 && enemyKeys.length === 0) {
			return this.showSimple("No picks yet");
		}

		const ally = championStats.analyzeComp(allyKeys);
		const enemy = championStats.analyzeComp(enemyKeys);

		const allyStr = ally.count > 0 ? `You: ${compLabel(ally)}` : "You: —";
		const enemyStr = enemy.count > 0 ? `Foe: ${compLabel(enemy)}` : "Foe: —";

		// ── Advice (priority order) ──
		let advice = "";
		let adviceColor = GRAY;
		if (need) {
			advice = `→ ${needAdvice(need)}`;
			adviceColor = YELLOW;
		} else if (enemy.count >= 3) {
			if (enemy.apCount === 0 && enemy.adCount >= 3) {
				advice = "→ Stack armor";
				adviceColor = GREEN;
			} else if (enemy.adCount === 0 && enemy.apCount >= 3) {
				advice = "→ Stack MR";
				adviceColor = GREEN;
			}
		}
		if (!advice && ally.count >= 3) {
			if (!ally.hasTank && ally.avgDefense < 5.5) {
				advice = "⚠ No frontline";
				adviceColor = YELLOW;
			} else if (ally.adCount >= 3 && ally.apCount === 0) {
				advice = "⚠ All AD comp";
				adviceColor = YELLOW;
			} else if (ally.apCount >= 3 && ally.adCount === 0) {
				advice = "⚠ All AP comp";
				adviceColor = YELLOW;
			} else {
				advice = "✓ Balanced comp";
				adviceColor = GREEN;
			}
		}

		// Enemy damage split bar: share of AD (red) vs AP (blue-ish bg)
		const enemyDmgTotal = enemy.apCount + enemy.adCount;
		const adShare = enemyDmgTotal > 0 ? Math.round((enemy.adCount / enemyDmgTotal) * 100) : 50;

		const allyColor = ally.count >= 3 && !ally.hasTank ? YELLOW : "#FFFFFF";
		const enemyColor = enemyDmgTotal >= 3 && (adShare >= 75 || adShare <= 25) ? GREEN : "#FFFFFF";

		const displayKey = `${allyStr}|${enemyStr}|${advice}|${adShare}`;
		for (const a of this.actions) {
			if (this.lastDisplay.get(a.id) === displayKey) continue;
			this.lastDisplay.set(a.id, displayKey);

			if (a.isDial()) {
				await a.setFeedback({
					title: "COMP CHECK",
					ally_text: { value: allyStr, color: allyColor },
					enemy_text: { value: enemyStr, color: enemyColor },
					advice_text: { value: advice, color: adviceColor },
					dmg_bar: { value: adShare, bar_fill_c: RED },
				});
			} else {
				await a.setImage("");
				const allyShort = ally.count > 0 ? compLabel(ally) : "—";
				const enemyShort = enemy.count > 0 ? `vs ${compLabel(enemy)}` : "";
				const adviceShort = need ? needAdvice(need, 0) : advice.replace("→ ", "").replace("⚠ ", "⚠").replace("✓ ", "✓");
				await a.setTitle(`${allyShort}\n${enemyShort}\n${adviceShort}`);
			}
		}
	}
}

/** Compact comp label: "2AP 2AD +Tank" / "4AD!" */
function compLabel(p: TeamProfile): string {
	const parts: string[] = [];
	if (p.apCount > 0) parts.push(`${p.apCount}AP`);
	if (p.adCount > 0) parts.push(`${p.adCount}AD`);
	const mixed = p.count - p.apCount - p.adCount;
	if (mixed > 0) parts.push(`${mixed}mx`);
	if (p.hasTank) parts.push("🛡");
	return parts.join(" ") || "—";
}
