import {
	action,
	SingletonAction,
	WillAppearEvent,
	WillDisappearEvent,
} from "@elgato/streamdeck";
import streamDeck from "@elgato/streamdeck";
import { gameClient } from "../services/game-client";
import { KEY, photoKey, showKey, showText } from "../services/key-image";
import { gameMode } from "../services/game-mode";
import { getChampionIconByName } from "../services/lol-icons";
import type { GamePlayer } from "../types/lol";
import { numPref } from "../services/prefs";
import { formatGold } from "../services/gold";
import { toLane } from "../services/my-lane";
import { duelRecord, formatDuel, isFed, type DuelRecord } from "../services/lane-events";
import { openDial, showDial } from "../services/dial-image";

const logger = streamDeck.logger.createScope("LaneIntel");

const GREEN = "#2ECC71";
const RED = "#E74C3C";
const GRAY = "#AAAAAA";

/** Format gold value: 1250 → "1.3k", 850 → "850" */
/**
 * Lane Intel action — live surveillance of your lane opponent.
 *
 * Uses only official Live Client Data (allPlayers is public spectator
 * data — level and items, no positions/fog-of-war).
 *
 * Shows:
 *   - Level comparison with power-spike alerts (6 / 11 / 16)
 *   - Item value differential (gold-lead proxy)
 *   - Enemy death timer (the time only: whether to push is not something the scoreboard tells)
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
			openDial(ev.action);
			ev.action.setFeedbackLayout("layouts/canvas.json");
			return showDial(ev.action, "lane-intel", {
				champ_icon: "",
				title: "LANE INTEL",
				level_text: "Waiting...",
				items_text: "",
				value_bar: { value: 50 },
				spike_text: "",
			});
		}
		return showText(ev.action, "Lane\nIntel");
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
				await showDial(a, "lane-intel", {
					champ_icon: "",
					title: "LANE INTEL",
					level_text: level,
					items_text: items,
					value_bar: { value: 50 },
					spike_text: spike,
				});
			} else {
				await showText(a, `Lane\n${level}`);
			}
		}
	}

	private async updateAll(): Promise<void> {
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
		const itemShort = Math.abs(diff) < itemGap ? "even" : `${diff > 0 ? "+" : "-"}${formatGold(Math.abs(diff))}`;
		const total = myVal + foeVal;
		const barValue = total > 0 ? Math.round((myVal / total) * 100) : 50;

		// ── CS differential (public scoreboard data) ──
		// ── Duel record: kills between you and your lane opponent (public kill feed) ──
		const duel = duelRecord(allData.events?.Events ?? [], me, enemy, allData.allPlayers);
		const duelStr = formatDuel(duel);
		this.warnIfUnmatched(duel);
		// One line per duel change or unattributed kill (names match ~100% in real games)
		const feed = `${duel.totalKills - duel.resolvedKills} unattributed, duel ${duel.myKills}-${duel.foeKills}`;
		if (duel.totalKills > 0 && feed !== this.lastFeedLog) {
			this.lastFeedLog = feed;
			logger.info(`Kill feed: ${duel.totalKills} kills, ${feed}`);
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
			spikeStr = `💀 Foe dead ${Math.ceil(enemy.respawnTimer)}s`;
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
		const displayKey = `${enemy.championName}|${levelStr}|${statStr}|${spikeStr}|${duelStr}|${diff}`;
		const icon = enemy.championName ? await getChampionIconByName(enemy.championName) : null;

		for (const a of this.actions) {
			if (this.lastDisplay.get(a.id) === displayKey) continue;
			this.lastDisplay.set(a.id, displayKey);

			if (a.isDial()) {
				await showDial(a, "lane-intel", {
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
				// Minions or items (or 2 levels) say who is ahead; when they disagree, nobody clearly is
				const levels = myLevel - foeLevel;
				const ahead = csDiff >= csGap || diff >= itemGap || levels >= 2;
				const behind = csDiff <= -csGap || diff <= -itemGap || levels <= -2;
				const [word, color] = enemy.isDead ? ["DEAD", KEY.good]
					: ahead && !behind ? ["AHEAD", KEY.good]
					: behind && !ahead ? ["BEHIND", KEY.bad]
					: ["EVEN", KEY.even];
				const big = enemy.isDead ? `${Math.ceil(enemy.respawnTimer)}s`
					: Math.abs(diff) >= itemGap || csDiff === 0 ? `${diff > 0 ? "+" : diff < 0 ? "-" : ""}${formatGold(Math.abs(diff))}`
					: `${csSign}${csDiff} CS`;
				await showKey(a, photoKey({
					art: icon, dim: enemy.isDead, big, word, color,
					name: enemy.isDead ? enemy.championName : `Lv ${myLevel} v ${foeLevel}`,
				}));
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
		const lane = toLane(me.position); // "NONE" would match the first enemy without a position
		if (!lane) return null;
		return allPlayers.find((p) => p.team !== me.team && toLane(p.position) === lane) ?? null;
	}

	/** Total shop value of a player's current items (gold-lead proxy). */
	private itemValue(p: GamePlayer): number {
		return p.items.reduce((sum, item) => sum + (item.price ?? 0) * (item.count || 1), 0);
	}
}
