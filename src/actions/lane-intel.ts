import {
	action,
	SingletonAction,
	WillAppearEvent,
	WillDisappearEvent,
} from "@elgato/streamdeck";
import streamDeck from "@elgato/streamdeck";
import { gameClient } from "../services/game-client";
import { gameMode } from "../services/game-mode";
import { getChampionIconByName } from "../services/lol-icons";
import type { GamePlayer } from "../types/lol";
import { numPref } from "../services/prefs";
import { duelRecord, formatDuel, isFed, type DuelRecord } from "../services/lane-events";

const logger = streamDeck.logger.createScope("LaneIntel");

const GREEN = "#2ECC71";
const RED = "#E74C3C";
const GRAY = "#AAAAAA";

/** Format gold value: 1250 → "1.3k", 850 → "850" */
function fmtG(g: number): string {
	return g >= 1000 ? `${(g / 1000).toFixed(1)}k` : `${Math.round(g)}`;
}

/**
 * Lane Intel action — live surveillance of your lane opponent.
 *
 * Uses only official Live Client Data (allPlayers is public spectator
 * data — level and items, no positions/fog-of-war).
 *
 * Shows:
 *   - Level comparison with power-spike alerts (6 / 11 / 16)
 *   - Item value differential (gold-lead proxy)
 *   - Enemy death timer (window to push/roam)
 */
@action({ UUID: "com.desstroct.lol-api.lane-intel" })
export class LaneIntel extends SingletonAction {
	private pollInterval: ReturnType<typeof setInterval> | null = null;
	private lastDisplay = new Map<string, string>();
	/** Log the kill-feed name mismatch once per game, not every poll */
	private warnedUnmatched = false;
	private lastFeedLog = "";

	override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
		this.startPolling();
		if (ev.action.isDial()) {
			ev.action.setFeedbackLayout("layouts/lane-intel.json");
			return ev.action.setFeedback({
				champ_icon: "",
				title: "LANE INTEL",
				level_text: "Waiting...",
				items_text: "",
				value_bar: { value: 50 },
				spike_text: "",
			});
		}
		return ev.action.setTitle("Lane\nIntel");
	}

	override onWillDisappear(ev: WillDisappearEvent): void | Promise<void> {
		this.lastDisplay.delete(ev.action.id);
		if (this.actions.length === 0) this.stopPolling();
	}

	private startPolling(): void {
		if (this.pollInterval) return;
		this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`));
		this.pollInterval = setInterval(() => this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`)), 2000);
	}

	private stopPolling(): void {
		if (this.pollInterval) {
			clearInterval(this.pollInterval);
			this.pollInterval = null;
		}
	}

	private async showSimple(level: string, items = "", spike = ""): Promise<void> {
		if (level === "No game") {
			this.warnedUnmatched = false;
			this.lastFeedLog = "";
		}
		for (const a of this.actions) {
			this.lastDisplay.set(a.id, "");
			if (a.isDial()) {
				await a.setFeedback({
					champ_icon: "",
					title: "LANE INTEL",
					level_text: level,
					items_text: items,
					value_bar: { value: 50 },
					spike_text: spike,
				});
			} else {
				await a.setImage("");
				await a.setTitle(`Lane\n${level}`);
			}
		}
	}

	private async updateAll(): Promise<void> {
		if (gameMode.isTFT()) return this.showSimple("N/A in TFT");

		const allData = await gameClient.getAllData();
		if (!allData) return this.showSimple("No game");

		const me = gameClient.findMe(allData);
		if (!me) return this.showSimple("?");

		// ARAM/Arena have no lane assignments — nothing to compare
		if (gameMode.isARAM() || gameMode.isArena()) return this.showSimple("N/A mode");

		const enemy = this.findEnemyLaner(me, allData.allPlayers);
		if (!enemy) return this.showSimple("No laner");

		// ── Level comparison ──
		const myLevel = me.level;
		const foeLevel = enemy.level;
		const levelStr = `Lv ${myLevel} vs ${foeLevel}`;
		const levelColor = myLevel > foeLevel ? GREEN : myLevel < foeLevel ? RED : "#FFFFFF";

		// ── Item value differential (gold-lead proxy) ──
		const myVal = this.itemValue(me);
		const foeVal = this.itemValue(enemy);
		const diff = myVal - foeVal;
		const csGap = numPref("laneCsGap");
		const itemGap = numPref("laneItemGap");
		const itemShort = Math.abs(diff) < itemGap ? "even" : `${diff > 0 ? "+" : "-"}${fmtG(Math.abs(diff))}`;
		const total = myVal + foeVal;
		const barValue = total > 0 ? Math.round((myVal / total) * 100) : 50;

		// ── CS differential (public scoreboard data) ──
		// ── Duel record: kills between you and your lane opponent (public kill feed) ──
		const duel = duelRecord(allData.events?.Events ?? [], me, enemy, allData.allPlayers);
		const duelStr = formatDuel(duel);
		this.warnIfUnmatched(duel);
		// The kill feed name format could not be checked against a live game: this line shows, once per change,
		// how many kills were seen, how many matched a player, and the duel
		const feed = `${duel.totalKills} kills, ${duel.resolvedKills} attributed, duel ${duel.myKills}-${duel.foeKills}`;
		if (duel.totalKills > 0 && feed !== this.lastFeedLog) {
			this.lastFeedLog = feed;
			logger.info(`Kill feed: ${feed}`);
		}

		const csDiff = me.scores.creepScore - enemy.scores.creepScore;
		const csSign = csDiff > 0 ? "+" : "";
		const csStr = csDiff === 0 ? "CS even" : `CS ${csSign}${csDiff}`;
		const statStr = `${csStr} · Itm ${itemShort}`;
		// One colour for two stats: any clear deficit turns the line red,
		// otherwise any clear lead turns it green
		const statColor = csDiff <= -csGap || diff <= -itemGap ? RED
			: csDiff >= csGap || diff >= itemGap ? GREEN
			: GRAY;

		// ── Spike / status alert (priority order) ──
		let spikeStr: string;
		let spikeColor: string;
		if (enemy.isDead) {
			spikeStr = `💀 Dead ${Math.ceil(enemy.respawnTimer)}s — push!`;
			spikeColor = GREEN;
		} else {
			const spike = [16, 11, 6].find((l) => foeLevel >= l && myLevel < l);
			const mySpike = [16, 11, 6].find((l) => myLevel >= l && foeLevel < l);
			if (spike) {
				spikeStr = `⚠ Enemy hit ${spike}!`;
				spikeColor = RED;
			} else if (mySpike) {
				spikeStr = `✓ You hit ${mySpike} first`;
				spikeColor = GREEN;
			} else if (isFed(enemy)) {
				spikeStr = `⚠ Foe fed ${enemy.scores.kills}/${enemy.scores.deaths}`;
				spikeColor = RED;
			} else if (foeLevel - myLevel >= 2) {
				spikeStr = "⚠ Level deficit";
				spikeColor = RED;
			} else if (myLevel - foeLevel >= 2) {
				spikeStr = "✓ Level lead";
				spikeColor = GREEN;
			} else {
				spikeStr = "Even lane";
				spikeColor = GRAY;
			}
		}

		// ── Render (dedup) ──
		const displayKey = `${enemy.championName}|${levelStr}|${statStr}|${spikeStr}|${duelStr}`;
		const icon = enemy.championName ? await getChampionIconByName(enemy.championName) : null;

		for (const a of this.actions) {
			if (this.lastDisplay.get(a.id) === displayKey) continue;
			this.lastDisplay.set(a.id, displayKey);

			if (a.isDial()) {
				await a.setFeedback({
					champ_icon: icon ?? "",
					// With a duel on record the name is shortened to make room: "VS ZED 1-2"
					title: duelStr
						? {
							value: `VS ${enemy.championName.toUpperCase().slice(0, 8)} ${duelStr}`,
							color: duel.myKills > duel.foeKills ? GREEN : duel.myKills === duel.foeKills ? GRAY : RED,
						}
						: `VS ${enemy.championName.toUpperCase().slice(0, 12)}`,
					level_text: { value: levelStr, color: levelColor },
					items_text: { value: statStr, color: statColor },
					value_bar: {
						value: barValue,
						bar_fill_c: diff >= 0 ? GREEN : "#F1C40F",
					},
					spike_text: { value: spikeStr, color: spikeColor },
				});
			} else {
				if (icon) await a.setImage(icon);
				const alertShort = enemy.isDead
					? `💀${Math.ceil(enemy.respawnTimer)}s`
					: spikeStr.startsWith("⚠") ? "⚠" : "";
				const diffShort = Math.abs(diff) < itemGap ? "" : ` ${diff > 0 ? "+" : "-"}${fmtG(Math.abs(diff))}`;
				const csShort = csDiff === 0 ? "" : `CS${csSign}${csDiff}`;
				await a.setTitle(`${myLevel}v${foeLevel}${diffShort}\n${alertShort || csShort}`);
			}
		}
	}

	/**
	 * The feed has used several name formats over time. When it reports kills
	 * but none match anyone in the game, say so once: otherwise the duel record
	 * would just never appear and nothing would explain why.
	 */
	private warnIfUnmatched(d: DuelRecord): void {
		if (this.warnedUnmatched || d.totalKills < 3 || d.resolvedKills > 0) return;
		this.warnedUnmatched = true;
		logger.warn(`${d.totalKills} kill events but none matched a player name — duel record unavailable`);
	}

	/** Find the enemy player assigned to the same position as us. */
	private findEnemyLaner(me: GamePlayer, allPlayers: GamePlayer[]): GamePlayer | null {
		if (!me.position || me.position === "") return null;
		return allPlayers.find((p) => p.team !== me.team && p.position === me.position) ?? null;
	}

	/** Total shop value of a player's current items (gold-lead proxy). */
	private itemValue(p: GamePlayer): number {
		return p.items.reduce((sum, item) => sum + (item.price ?? 0) * (item.count || 1), 0);
	}
}
