import {
	action,
	SingletonAction,
	WillAppearEvent,
	WillDisappearEvent,
} from "@elgato/streamdeck";
import streamDeck from "@elgato/streamdeck";
import { gameClient } from "../services/game-client";
import { KEY, photoKey, showKey, showText } from "../services/key-image";
import { getChampionIconByName } from "../services/lol-icons";
import { numPref } from "../services/prefs";
import { formatGold } from "../services/gold";
import { openDial, showDial } from "../services/dial-image";

const logger = streamDeck.logger.createScope("DeathTimer");

/**
 * Death Timer action — shows your respawn countdown when you die in-game.
 *
 * Key display:
 *   ALIVE → champion icon + "ALIVE"
 *   DEAD  → skull/red + "DEAD 23s"
 *   No game → "Death\nTimer"
 *
 * Dial display:
 *   Rich layout with champion icon, status, respawn bar
 */
@action({ UUID: "com.desstroct.lol-api.death-timer" })
export class DeathTimer extends SingletonAction {
	private pollInterval: ReturnType<typeof setInterval> | null = null;
	private lastDeadMap = new Map<string, boolean>();

	override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
		this.startPolling();
		if (ev.action.isDial()) {
			openDial(ev.action);
			ev.action.setFeedbackLayout("layouts/canvas.json");
			return showDial(ev.action, "death-timer", {
				champ_icon: "",
				status_text: "Death Timer",
				timer_text: "Waiting...",
				respawn_bar: { value: 0 },
			});
		}
		return showText(ev.action, "Death\nTimer");
	}

	override onWillDisappear(ev: WillDisappearEvent): void | Promise<void> {
		this.lastDeadMap.delete(ev.action.id);
		if (this.actions.length === 0) this.stopPolling();
	}

	private startPolling(): void {
		if (this.pollInterval) return;
		this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`));
		// Fast polling (1s) for accurate countdown
		this.pollInterval = setInterval(() => this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`)), 1000);
	}

	private stopPolling(): void {
		if (this.pollInterval) {
			clearInterval(this.pollInterval);
			this.pollInterval = null;
		}
	}

	private async updateAll(): Promise<void> {
		const allData = await gameClient.getAllData();

		if (!allData) {
			for (const a of this.actions) {
				this.lastDeadMap.set(a.id, false);
				if (a.isDial()) {
					await showDial(a, "death-timer", {
						champ_icon: "",
						status_text: "Death Timer",
						timer_text: "No game",
						respawn_bar: { value: 0 },
					});
				} else {
					await showText(a, "Death\nTimer");
				}
			}
			return;
		}

		const me = gameClient.findMe(allData);

		if (!me) {
			for (const a of this.actions) {
				if (a.isDial()) {
					await showDial(a, "death-timer", { status_text: "?", timer_text: "", respawn_bar: { value: 0 } });
				} else {
					await showText(a, "Death\n?");
				}
			}
			return;
		}

		const champIcon = me.championName
			? await getChampionIconByName(me.championName)
			: null;

		if (me.isDead) {
			const respawnSec = Math.ceil(me.respawnTimer);
			// You can shop while dead: unspent gold is the actionable part of a death
			const gold = allData.activePlayer?.currentGold ?? 0;
			const canShop = gold >= numPref("shopPromptGold");
			const goldStr = formatGold(gold);
			const barValue = Math.min(100, Math.round((respawnSec / 60) * 100));

			for (const a of this.actions) {
				this.lastDeadMap.set(a.id, true);
				if (a.isDial()) {
					await showDial(a, "death-timer", {
						champ_icon: champIcon ?? "",
						status_text: canShop ? { value: `🛒 ${goldStr}`, color: "#FFD700" } : "💀 DEAD",
						timer_text: `${respawnSec}s`,
						respawn_bar: { value: barValue, bar_fill_c: "#E74C3C" },
					});
				} else {
					await showKey(a, photoKey({ art: champIcon, dim: true, big: `${respawnSec}s`, word: "DEAD", color: canShop ? KEY.caution : KEY.quiet, name: canShop ? `Shop ${goldStr}` : me.championName }));
				}
			}
		} else {
			const { kills, deaths, assists } = me.scores;
			const kdaText = `${kills}/${deaths}/${assists}`;
			for (const a of this.actions) {
				const wasJustDead = this.lastDeadMap.get(a.id) ?? false;
				this.lastDeadMap.set(a.id, false);
				if (a.isDial()) {
					await showDial(a, "death-timer", {
						champ_icon: champIcon ?? "",
						status_text: wasJustDead ? "RESPAWNED!" : `Alive · Lv${me.level}`,
						timer_text: kdaText,
						respawn_bar: { value: 100, bar_fill_c: "#2ECC71" },
					});
				} else {
					await showKey(a, photoKey({ art: champIcon, sign: "check", word: "ALIVE", color: wasJustDead ? KEY.good : KEY.quiet, name: `Lv ${me.level}` }));
				}
			}
		}
	}
}
