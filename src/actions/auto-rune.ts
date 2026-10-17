import {
	action,
	DialRotateEvent,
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
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { lcuConnector } from "../services/lcu-connector";
import { lcuApi } from "../services/lcu-api";
import { gameMode } from "../services/game-mode";
import { dataDragon } from "../services/data-dragon";
import { HoldDetector } from "../services/hold";
import { runeData, RunePageData } from "../services/rune-data";
import { ChampionStats } from "../services/champion-stats";
import { findEnemyLaner } from "../services/champ-select-utils";
import { getRuneIcon, getSpellIconById } from "../services/lol-icons";
import { getChampionSpells } from "../services/spell-data";

const logger = streamDeck.logger.createScope("AutoRune");

// ─── Summoner spell types & defaults ───
// (Previously imported from lolalytics-build.ts, now local since SSR is blocked by Cloudflare)

export interface SummonerSpellCombo {
	ids: number[];
	winRate: number;
	pickRate: number;
	games: number;
	source: "most_common" | "highest_wr";
	/** True when using lane-based defaults (no API data available) */
	isDefault?: boolean;
}

/** Well-known default summoner spells per lane when API data is unavailable. */
function getDefaultSpells(lane: string): SummonerSpellCombo {
	const FLASH = 4, IGNITE = 14, TELEPORT = 12, HEAL = 7, SMITE = 11, SNOWBALL = 32, EXHAUST = 3;
	const defaults: Record<string, [number, number]> = {
		jungle:  [SMITE, FLASH],
		support: [FLASH, EXHAUST],
		bottom:  [FLASH, HEAL],
		middle:  [FLASH, IGNITE],
		top:     [FLASH, TELEPORT],
		aram:    [FLASH, SNOWBALL],
	};
	const ids = defaults[lane] ?? [FLASH, IGNITE];
	return { ids, winRate: 0, pickRate: 0, games: 0, source: "most_common", isDefault: true };
}

/** Human-readable spell name for logging. */
const SPELL_NAME: Record<number, string> = {
	1: "Cleanse", 3: "Exhaust", 4: "Flash", 6: "Ghost", 7: "Heal",
	11: "Smite", 12: "TP", 13: "Clarity", 14: "Ignite", 21: "Barrier", 32: "Snowball",
};
function spellNames(ids: number[]): string {
	return ids.map((id) => SPELL_NAME[id] ?? `?${id}`).join("+");
}

// ─── Image caches ───
const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const keystoneCache = new Map<number, string>(); // keystoneId → raw base64
const treeCache = new Map<number, string>(); // treeStyleId → raw base64
const composedCache = new Map<string, string>(); // "keystoneId:treeId" → data URI

/** Load a keystone icon as raw base64. Tries local disk first, falls back to DDragon CDN. */
async function getKeystoneBase64(keystoneId: number): Promise<string | null> {
	if (keystoneCache.has(keystoneId)) return keystoneCache.get(keystoneId)!;
	// Primary: local bundled PNG (fast, no network)
	try {
		const imgPath = join(PLUGIN_DIR, "imgs", "actions", "auto-rune", "keystones", `${keystoneId}@2x.png`);
		const b64 = (await readFile(imgPath)).toString("base64");
		keystoneCache.set(keystoneId, b64);
		return b64;
	} catch {
		// Local file missing — fall through to CDN
	}
	// Fallback: fetch from DDragon perk-images CDN (handles new keystones added in patches)
	const dataUri = await getRuneIcon(keystoneId);
	if (!dataUri) return null;
	const prefix = "data:image/png;base64,";
	if (!dataUri.startsWith(prefix)) return null;
	const b64 = dataUri.slice(prefix.length);
	keystoneCache.set(keystoneId, b64);
	return b64;
}

/** Load a rune tree style icon from disk as raw base64 (cached) */
async function getTreeBase64(treeStyleId: number): Promise<string | null> {
	if (treeCache.has(treeStyleId)) return treeCache.get(treeStyleId)!;
	try {
		const imgPath = join(PLUGIN_DIR, "imgs", "actions", "auto-rune", "trees", `${treeStyleId}@2x.png`);
		const b64 = (await readFile(imgPath)).toString("base64");
		treeCache.set(treeStyleId, b64);
		return b64;
	} catch {
		return null;
	}
}

// LoL color palette (must match generate-icons.mjs)
const GOLD = "#C89B3C";
const DARK_BLUE = "#0A1428";

const GREEN = "#27AE60";

/**
 * Compose an SVG key image with primary keystone (large, centered) and
 * secondary tree icon (small badge, bottom-right corner).
 * When applied=true, the border turns green to indicate runes are active.
 * Returns a data:image/svg+xml;base64 URI ready for setImage().
 */
async function composeRuneImage(keystoneId: number, subStyleId: number, applied: boolean): Promise<string | null> {
	const cacheKey = `${keystoneId}:${subStyleId}:${applied ? 1 : 0}`;
	if (composedCache.has(cacheKey)) return composedCache.get(cacheKey)!;

	const ksB64 = await getKeystoneBase64(keystoneId);
	if (!ksB64) return null;
	const treeB64 = await getTreeBase64(subStyleId);

	const S = 144; // @2x key size
	const br = applied ? 5 : 3; // thicker border when applied
	const cr = 14; // corner radius
	const pad = 14; // inner padding for keystone
	const ksSize = S - pad * 2; // keystone icon area

	// Secondary tree badge position (bottom-right)
	const badgeSize = 44;
	const badgeX = S - badgeSize - 6;
	const badgeY = S - badgeSize - 6;
	const badgeCx = badgeX + badgeSize / 2;
	const badgeCy = badgeY + badgeSize / 2;
	const badgeR = badgeSize / 2;

	const treeBadge = treeB64
		? `<circle cx="${badgeCx}" cy="${badgeCy}" r="${badgeR + 3}" fill="${DARK_BLUE}" stroke="${GOLD}" stroke-width="1.5"/>
		   <clipPath id="tc"><circle cx="${badgeCx}" cy="${badgeCy}" r="${badgeR}"/></clipPath>
		   <image href="data:image/png;base64,${treeB64}" x="${badgeX}" y="${badgeY}" width="${badgeSize}" height="${badgeSize}" clip-path="url(#tc)"/>`
		: "";

	const borderColor = applied ? GREEN : GOLD;
	const glowColor = applied ? GREEN : GOLD;
	const glowOpacity = applied ? "0.45" : "0.22";
	const glowRadius = applied ? 68 : 55;

	// Green checkmark badge (top-right) when applied
	const checkBadge = applied
		? `<circle cx="120" cy="24" r="16" fill="${GREEN}"/>
		   <circle cx="120" cy="24" r="16" fill="none" stroke="#1a7a3a" stroke-width="1.5"/>
		   <path d="M111 24 l5 5 l10 -10" stroke="white" stroke-width="3.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`
		: "";

	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}">
		<rect width="${S}" height="${S}" rx="${cr}" fill="${DARK_BLUE}"/>
		<defs><radialGradient id="g" cx="50%" cy="50%" r="50%">
			<stop offset="0%" stop-color="${glowColor}" stop-opacity="${glowOpacity}"/>
			<stop offset="55%" stop-color="${glowColor}" stop-opacity="0.10"/>
			<stop offset="100%" stop-color="${glowColor}" stop-opacity="0"/>
		</radialGradient></defs>
		<circle cx="72" cy="72" r="${glowRadius}" fill="url(#g)"/>
		<rect x="${br}" y="${br}" width="${S - br * 2}" height="${S - br * 2}" rx="${cr - br}" stroke="${borderColor}" stroke-width="${br}" fill="none"/>
		<image href="data:image/png;base64,${ksB64}" x="${pad}" y="${pad}" width="${ksSize}" height="${ksSize}"/>
		${treeBadge}
		${checkBadge}
	</svg>`;

	const dataUri = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
	composedCache.set(cacheKey, dataUri);
	return dataUri;
}

/** Keystone-only data URI (for dial feedback that needs just the icon) */
async function getKeystoneImage(keystoneId: number): Promise<string | null> {
	const b64 = await getKeystoneBase64(keystoneId);
	return b64 ? `data:image/png;base64,${b64}` : null;
}

/** Name used for the managed rune page in the client */
const RUNE_PAGE_NAME = "LoL Companion";

@action({ UUID: "com.desstroct.lol-api.auto-rune" })
export class AutoRune extends SingletonAction<AutoRuneSettings> {
	private pollInterval: ReturnType<typeof setInterval> | null = null;
	/** Per-action instance state (supports multiple keys with different roles) */
	private actionStates = new Map<string, AutoRuneState>();
	/** Tap vs hold on keys */
	private hold = new HoldDetector((id) => this.longPress(id));

	override onWillAppear(ev: WillAppearEvent<AutoRuneSettings>): void | Promise<void> {
		this.startPolling();
		const role = ev.payload.settings.role ?? "auto";
		const roleLabel = role === "auto" ? "AUTO" : role.toUpperCase();
		const mode = ev.payload.settings.autoApply ? "Auto" : "Manual";
		if (ev.action.isDial()) {
			ev.action.setFeedbackLayout("layouts/auto-rune.json");
			return ev.action.setFeedback({
				title: `${mode} Rune · ${roleLabel}`,
				status_text: "",
				rune_name: "Waiting...",
				rune_info: "",
				wr_bar: { value: 0 },
			});
		}
		return ev.action.setTitle(`${mode} Rune\n${roleLabel}`);
	}

	override onWillDisappear(ev: WillDisappearEvent<AutoRuneSettings>): void | Promise<void> {
		this.actionStates.delete(ev.action.id);
		this.hold.cancel(ev.action.id);
		if (this.actions.length === 0) this.stopPolling();
	}

	/**
	 * Key: tap re-applies the selected runes, hold (0.5s) switches between
	 * "Highest WR" and "Most Common" — a key has no dial to rotate.
	 */
	override onKeyDown(ev: KeyDownEvent<AutoRuneSettings>): void {
		this.hold.down(ev.action.id);
	}

	override async onKeyUp(ev: KeyUpEvent<AutoRuneSettings>): Promise<void> {
		if (!this.hold.up(ev.action.id)) return;
		const state = this.getState(ev.action.id);
		// Manual click: force re-apply both runes and spells
		state.applied = false;
		state.spellsApplied = false;
		await this.applyRunesForAction(ev.action, state, ev.payload.settings);
	}

	/** Hold on a key: switch to the other rune build. */
	private async longPress(actionId: string): Promise<void> {
		const a = this.actions.find((x) => x.id === actionId);
		if (!a || !a.isKey()) return;
		const state = this.getState(actionId);
		if (state.lastRunes.length < 2) {
			await a.showAlert();
			return;
		}
		state.selectedIndex = (state.selectedIndex + 1) % state.lastRunes.length;
		state.applied = false;
		await this.renderAction(a, state, await a.getSettings());
		await a.showOk();
	}

	/** Dial rotation: toggle between "Highest WR" and "Most Common" builds */
	override async onDialRotate(ev: DialRotateEvent<AutoRuneSettings>): Promise<void> {
		const state = this.getState(ev.action.id);
		if (state.lastRunes.length < 2) return;
		state.selectedIndex = (state.selectedIndex + 1) % state.lastRunes.length;
		state.applied = false;
		await this.renderAction(ev.action, state, ev.payload.settings);
	}

	/** Dial press: apply runes */
	override async onDialUp(ev: DialUpEvent<AutoRuneSettings>): Promise<void> {
		const state = this.getState(ev.action.id);
		// Manual press: force re-apply both runes and spells
		state.applied = false;
		state.spellsApplied = false;
		await this.applyRunesForAction(ev.action, state, ev.payload.settings);
	}

	/** Touch tap: apply runes */
	override async onTouchTap(ev: TouchTapEvent<AutoRuneSettings>): Promise<void> {
		const state = this.getState(ev.action.id);
		// Manual tap: force re-apply both runes and spells
		state.applied = false;
		state.spellsApplied = false;
		await this.applyRunesForAction(ev.action, state, ev.payload.settings);
	}

	private getState(actionId: string): AutoRuneState {
		let s = this.actionStates.get(actionId);
		if (!s) {
			s = {
				lastChampKey: "", lastRunes: [], selectedIndex: 0, applied: false,
				spells: [], spellsApplied: false, lastSpellLane: "",
				lastEnemyKey: "", vsChampName: "", hoveredEnemyName: "",
				runeFetchFailedUntil: 0,
			};
			this.actionStates.set(actionId, s);
		}
		return s;
	}

	// ---- Polling loop ----

	private startPolling(): void {
		if (this.pollInterval) return;
		this.updateState().catch((e) => logger.error(`updateState error: ${e}`));
		this.pollInterval = setInterval(() => this.updateState().catch((e) => logger.error(`updateState error: ${e}`)), 3000);
	}

	private stopPolling(): void {
		if (this.pollInterval) {
			clearInterval(this.pollInterval);
			this.pollInterval = null;
		}
	}

	/**
	 * Core polling logic: detect champion select, fetch rune recommendations.
	 * Only auto-applies runes when champion is actually locked, not just hovered.
	 */
	private async updateState(): Promise<void> {
		if (!lcuConnector.isConnected()) {
			for (const a of this.actions) {
				if (a.isDial()) {
					await a.setFeedback({ keystone_icon: "", title: "Auto Rune", rune_name: "Offline", rune_info: "", wr_bar: { value: 0 } });
				} else {
					await a.setImage(""); await a.setTitle("Runes\nOffline");
				}
			}
			return;
		}

		// TFT doesn't use rune pages
		if (gameMode.isTFT()) {
			for (const a of this.actions) {
				if (a.isDial()) {
					await a.setFeedback({ keystone_icon: "", title: "Auto Rune", rune_name: "N/A in TFT", rune_info: "", wr_bar: { value: 0 } });
				} else {
					await a.setImage(""); await a.setTitle("Runes\nN/A TFT");
				}
			}
			return;
		}

		// Arena (2v2v2v2) — runes exist but Lolalytics has no Arena-specific data
		if (gameMode.isArena()) {
			for (const a of this.actions) {
				if (a.isDial()) {
					await a.setFeedback({ keystone_icon: "", title: "Auto Rune", rune_name: "N/A in Arena", rune_info: "", wr_bar: { value: 0 } });
				} else {
					await a.setImage(""); await a.setTitle("Runes\nN/A Arena");
				}
			}
			return;
		}

		const phase = await lcuApi.getGameflowPhase();
		if (phase !== "ChampSelect") {
			let hadState = false;
			for (const s of this.actionStates.values()) {
				if (s.lastChampKey !== "") hadState = true;
				s.lastChampKey = "";
				s.lastRunes = [];
				s.selectedIndex = 0;
				s.applied = false;
				s.spells = [];
				s.spellsApplied = false;
				s.lastSpellLane = "";
				s.lastEnemyKey = "";
				s.vsChampName = "";
				s.hoveredEnemyName = "";
			}
			if (hadState) {
				for (const a of this.actions) {
					const s = (await a.getSettings()) as AutoRuneSettings;
					const role = s.role ?? "auto";
					const roleLabel = role === "auto" ? "AUTO" : role.toUpperCase();
					const mode = s.autoApply ? "Auto" : "Manual";
					if (a.isDial()) {
						await a.setFeedback({
							keystone_icon: "",
							title: { value: `${mode} Rune · ${roleLabel}`, color: "#9B59B6" },
							status_text: "",
							rune_name: { value: "Waiting...", color: "#FFFFFF" },
							rune_info: "",
							wr_bar: { value: 0 },
						});
					} else {
						await a.setImage("");
						await a.setTitle(`${mode} Rune\n${roleLabel}`);
					}
				}
			}
			return;
		}

		// We're in champ select — find our champion
		const session = await lcuApi.getChampSelectSession();
		if (!session) return;

		const localCell = session.localPlayerCellId;
		const me = session.myTeam.find((p) => p.cellId === localCell);
		if (!me || me.championId <= 0) return;

		const champKey = String(me.championId);
		const champ = dataDragon.getChampionByKey(champKey);
		if (!champ) return;

		// Flatten once — reused for both our lock check and enemy lock check below
		const allActions = session.actions.flat();

		// Check if our pick is locked (completed), not just hovered
		const isLocked = allActions.some(
			(act) => act.actorCellId === localCell && act.type === "pick" && act.completed && act.championId > 0,
		);

		const champAlias = ChampionStats.toLolalytics(champ.id);

		for (const a of this.actions) {
			const s = (await a.getSettings()) as AutoRuneSettings;
			const state = this.getState(a.id);

			const myPosition = (s.role && s.role !== "auto" ? s.role : null) ?? me.assignedPosition ?? "";
			const effectivePosition = myPosition;
			const lane = gameMode.isARAM()
				? "aram"
				: ChampionStats.toLolalyticsLane(effectivePosition || "top");

			// Detect enemy laner for matchup-specific data
			const enemyInfo = (s.matchup !== false && !gameMode.isARAM())
				? findEnemyLaner(session, myPosition)
				: null;

			// Only trigger matchup fetch once enemy laner has locked their pick
			const isEnemyLocked = enemyInfo
				? allActions.some(
					(act) => act.actorCellId === enemyInfo.player.cellId
						&& act.type === "pick"
						&& act.completed
						&& act.championId > 0,
				  )
				: false;
			const lockedEnemyAlias = isEnemyLocked ? enemyInfo!.alias : "";

			// Always update hover display — no re-fetch, just for the "?" preview
			state.hoveredEnemyName = enemyInfo?.name ?? "";

			const champChanged = champKey !== state.lastChampKey;
			const enemyChanged = lockedEnemyAlias !== state.lastEnemyKey;
			// Retry once the cooldown expires if we still have no rune data
			const shouldRetry = state.lastRunes.length === 0 && Date.now() >= state.runeFetchFailedUntil && state.lastChampKey !== "";

			if (!champChanged && !enemyChanged && !shouldRetry) {
				// Same champion, same enemy — check auto-apply for runes AND spells
				const shouldAutoApply = s.autoApply;
				if (isLocked && shouldAutoApply && (!state.applied || !state.spellsApplied) && state.lastRunes.length > 0) {
					await this.applyRunesForAction(a, state, s);
				}
				continue;
			}

			if (champChanged) {
				// New champion — reset everything
				state.lastChampKey = champKey;
				state.lastRunes = [];
				state.selectedIndex = 0;
				state.applied = false;
				state.spells = [];
				state.spellsApplied = false;
				state.runeFetchFailedUntil = 0;
			}

			// Track enemy lock changes (hover changes don't trigger re-fetch)
			if (enemyChanged) {
				state.lastEnemyKey = lockedEnemyAlias;
				state.vsChampName = isEnemyLocked ? (enemyInfo?.name ?? "") : "";
				// Reset applied state so matchup runes get re-applied when enemy locks
				if (!champChanged && lockedEnemyAlias) {
					state.applied = false;
					state.spellsApplied = false;
					state.selectedIndex = 0;
				}
			}

			// Show loading state — include hover name with "?" if enemy isn't locked yet
			const loadingVsName = state.vsChampName || state.hoveredEnemyName;
			const vsLabel = loadingVsName
				? ` vs ${loadingVsName}${state.vsChampName ? "" : "?"}`
				: "";
			if (a.isDial()) {
				await a.setFeedback({
					title: { value: `${champ.name}${vsLabel}`, color: "#9B59B6" },
					status_text: "",
					rune_name: { value: "Searching...", color: "#FFFFFF" },
					rune_info: "",
					wr_bar: { value: 0 },
				});
			} else {
				await a.setTitle(`${champ.name}\nSearching...`);
			}

			// Cooldown: back off 30s after a failed fetch instead of hammering every 3s
			if (Date.now() < state.runeFetchFailedUntil) continue;

			// Fetch runes — matchup-specific only when enemy laner is locked
			const vsAlias = lockedEnemyAlias || undefined;

			try {
				const runes = await runeData.getRecommendedRunes(champAlias, lane, vsAlias);

				// If matchup data has too few games (<50), fall back to generic
				if (vsAlias && runes.length > 0 && runes[0].games < 50) {
					logger.info(`Matchup data for ${champ.name} vs ${state.vsChampName} has only ${runes[0].games} games, using generic`);
					const genericRunes = await runeData.getRecommendedRunes(champAlias, lane);
					state.lastRunes = genericRunes;
					state.vsChampName = ""; // clear matchup label since we're using generic
				} else {
					state.lastRunes = runes;
				}

				// Champion-specific spells from static Lolalytics data, with lane-aware fallback.
				// Re-fetch spells if lane changed (e.g. role swap during champ select).
				if (state.spells.length === 0 || state.lastSpellLane !== lane) {
					if (state.lastSpellLane && state.lastSpellLane !== lane) {
						logger.info(`Lane changed ${state.lastSpellLane} → ${lane}, refreshing spells`);
						state.spellsApplied = false;
					}
					state.lastSpellLane = lane;
					const champSpells = getChampionSpells(champ.id, lane);
					if (champSpells) {
						state.spells = [{ ids: champSpells, winRate: 0, pickRate: 0, games: 0, source: "most_common" as const }];
						logger.info(`Champion spells for ${champ.name} ${lane}: ${spellNames(champSpells)}`);
					} else {
						state.spells = [getDefaultSpells(lane)];
						logger.info(`Default spells for ${champ.name} ${lane}: ${spellNames(state.spells[0].ids)}`);
					}
				}

				if (state.lastRunes.length > 0) {
					const src = vsAlias && state.vsChampName ? `vs ${state.vsChampName}` : "generic";
					logger.info(`Runes for ${champ.name} ${lane} (${src}): ${state.lastRunes[0].keystoneName} (${state.lastRunes[0].winRate}%)`);

					// Auto-apply only when champion is locked
					if (isLocked && s.autoApply) {
						await this.applyRunesForAction(a, state, s);
					}
				}

				await this.renderAction(a, state, s);
			} catch (e) {
				logger.error(`Failed to get runes: ${e}`);
				// Back off 30s before retrying — avoids hammering the API on repeated failures
				state.runeFetchFailedUntil = Date.now() + 30_000;
			}
		}
	}

	// ---- Rendering ----

	private async renderAction(
		a: DialAction<AutoRuneSettings> | KeyAction<AutoRuneSettings>,
		state: AutoRuneState,
		settings: AutoRuneSettings,
	): Promise<void> {
		const rune = state.lastRunes[state.selectedIndex];
		const champ = state.lastChampKey ? dataDragon.getChampionByKey(state.lastChampKey) : null;
		const champName = champ?.name ?? "?";
		const mode = settings.autoApply ? "Auto" : "Manual";

		if (!rune) {
			if (a.isDial()) {
				await a.setFeedback({
					keystone_icon: "",
					title: { value: `${champName} · ${mode}`, color: "#9B59B6" },
					status_text: "",
					rune_name: { value: "No data", color: "#FFFFFF" },
					rune_info: "",
					wr_bar: { value: 0 },
				});
			} else {
				await a.setImage("");
				await a.setTitle(`${champName}\nNo data`);
			}
			return;
		}

		const label = rune.source === "highest_wr" ? "Best WR" : "Popular";
		const fullyApplied = state.applied && state.spellsApplied;
		const appliedMark = fullyApplied ? " ✅" : state.applied ? " ✓" : "";
		const gamesStr = rune.games >= 1000 ? `${(rune.games / 1000).toFixed(1)}k` : `${rune.games}`;
		const barColor = state.applied ? GREEN
			: rune.winRate >= 54 ? "#2ECC71"
			: rune.winRate >= 50 ? "#F1C40F"
			: "#E74C3C";
		// Locked enemy = matchup runes active; hovering enemy = preview with "?"
		const isMatchupActive = !!state.vsChampName;
		const displayVsName = state.vsChampName || state.hoveredEnemyName;
		const hoverSuffix = !isMatchupActive && displayVsName ? "?" : "";

		// Get the keystone icon for the detected rune
		const keystoneId = rune.selectedPerkIds[0];
		const keystoneImg = await getKeystoneImage(keystoneId);

		const spellIds = state.spells[0]?.ids ?? [];
		const [spell1Icon, spell2Icon] = await Promise.all([
			spellIds[0] ? getSpellIconById(spellIds[0]) : Promise.resolve(null),
			spellIds[1] ? getSpellIconById(spellIds[1]) : Promise.resolve(null),
		]);

		const shortChamp = champName.length > 10 ? champName.slice(0, 9) + "…" : champName;
		const shortVs = displayVsName
			? (displayVsName.length > 8
				? ` v ${displayVsName.slice(0, 7)}…${hoverSuffix}`
				: ` v ${displayVsName}${hoverSuffix}`)
			: "";
		if (a.isDial()) {
			// Dial title + rune name turn green when applied for clear visual feedback
			const titleColor = state.applied ? GREEN : "#9B59B6";
			const nameColor = state.applied ? GREEN : "#FFFFFF";
			const statusLabel = fullyApplied ? "✓" : state.applied ? "✓" : "";
			const statusColor = fullyApplied ? GREEN : state.applied ? "#F1C40F" : "#555555";

			await a.setFeedback({
				keystone_icon: keystoneImg ?? "",
				title: { value: `${shortChamp}${shortVs} · ${label}`, color: titleColor },
				status_text: { value: statusLabel, color: statusColor },
				rune_name: { value: rune.keystoneName, color: nameColor },
				rune_info: `${rune.winRate}% WR · ${gamesStr} games · ${mode}${isMatchupActive ? " (matchup)" : ""}`,
				wr_bar: { value: rune.winRate, bar_fill_c: barColor },
				spell1_icon: spell1Icon ?? "",
				spell2_icon: spell2Icon ?? "",
			});
		} else {
			// Set key image: primary keystone + secondary tree badge, green border + checkmark when applied
			const composedImg = await composeRuneImage(keystoneId, rune.subStyleId, state.applied);
			if (composedImg) {
				await a.setImage(composedImg);
			} else if (keystoneImg) {
				await a.setImage(keystoneImg);
			}
			await a.setTitle(
				state.applied
					? `${champName}${appliedMark}${displayVsName ? `\nvs ${displayVsName}` : ""}`
					: `${champName}${displayVsName ? `\nvs ${displayVsName}${hoverSuffix}` : `\n${mode}`}`,
			);
		}
	}

	// ---- Rune application ----

	/**
	 * Apply the selected rune page to the League Client for a specific action instance.
	 * Strategy: find or create an editable page named RUNE_PAGE_NAME, then update it.
	 */
	private async applyRunesForAction(
		a: DialAction<AutoRuneSettings> | KeyAction<AutoRuneSettings>,
		state: AutoRuneState,
		settings: AutoRuneSettings,
	): Promise<void> {
		const rune = state.lastRunes[state.selectedIndex];
		if (!rune) {
			logger.warn("No rune data to apply");
			return;
		}

		if (!lcuConnector.isConnected()) {
			logger.warn("Not connected to LCU");
			return;
		}

		try {
			// Find our managed page (or any editable page)
			const pages = await lcuApi.getRunePages();
			let targetPage = pages.find((p) => p.name === RUNE_PAGE_NAME && p.isEditable);

			if (!targetPage) {
				// Find any editable page to overwrite
				targetPage = pages.find((p) => p.isEditable && p.isDeletable);
			}

			const pagePayload = {
				name: RUNE_PAGE_NAME,
				primaryStyleId: rune.primaryStyleId,
				subStyleId: rune.subStyleId,
				selectedPerkIds: rune.selectedPerkIds,
				current: true,
			};

			if (targetPage) {
				// Update existing page
				const result = await lcuApi.updateRunePage(targetPage.id, pagePayload);
				if (result) {
					logger.info(`Updated rune page ${targetPage.id} → ${rune.keystoneName}`);
					state.applied = true;
				} else {
					// If update fails, try delete + create — but save old data for recovery
					logger.debug("Update failed, trying delete + create");
					const backupPayload = {
						name: targetPage.name,
						primaryStyleId: targetPage.primaryStyleId,
						subStyleId: targetPage.subStyleId,
						selectedPerkIds: targetPage.selectedPerkIds,
						current: targetPage.isActive,
					};
					await lcuApi.deleteRunePage(targetPage.id);
					const created = await lcuApi.createRunePage(pagePayload);
					if (created) {
						logger.info(`Recreated rune page → ${rune.keystoneName}`);
						state.applied = true;
					} else {
						logger.error("Failed to create rune page, restoring backup");
						await lcuApi.createRunePage(backupPayload);
					}
				}
			} else {
				// No editable pages — try to make room by deleting one
				const editable = pages.filter((p) => p.isDeletable);
				if (editable.length > 0) {
					// Prefer to delete our own managed page over a user's custom page
					const toDelete = editable.find((p) => p.name === RUNE_PAGE_NAME)
						?? editable[editable.length - 1];
					await lcuApi.deleteRunePage(toDelete.id);
				}

				const created = await lcuApi.createRunePage(pagePayload);
				if (created) {
					logger.info(`Created new rune page → ${rune.keystoneName}`);
					state.applied = true;
				} else {
					logger.error("Failed to create rune page after cleanup");
				}
			}

			// Apply summoner spells if enabled (defaults to true)
			if (settings.autoSpells !== false && state.spells.length > 0 && !state.spellsApplied) {
				const bestSpells = state.spells[0];
				if (bestSpells.isDefault) {
					// Lane-based defaults are too generic to auto-apply:
					// they often match what the client already sets, and for champions
					// with non-standard spells (Ghost on Darius/Garen/Nasus, etc.)
					// they would overwrite the player's preferred choice.
					state.spellsApplied = true;
					logger.debug(`Skipping default spell apply (${spellNames(bestSpells.ids)}) — no champion-specific data`);
				} else {
					try {
						const spellOk = await lcuApi.setSummonerSpells(bestSpells.ids[0], bestSpells.ids[1]);
						if (spellOk) {
							state.spellsApplied = true;
							logger.info(`Applied summoner spells: ${spellNames(bestSpells.ids)}`);
						} else {
							logger.warn(`setSummonerSpells failed for ${spellNames(bestSpells.ids)} — LCU rejected`);
						}
					} catch (e) {
						logger.warn(`Failed to set summoner spells ${spellNames(bestSpells.ids)}: ${e}`);
					}
				}
			}

			// Re-render to show the ✅ mark
			await this.renderAction(a, state, settings);
		} catch (e) {
			logger.error(`applyRunes error: ${e}`);
		}
	}
}

interface AutoRuneState {
	lastChampKey: string;
	lastRunes: RunePageData[];
	selectedIndex: number;
	applied: boolean;
	/** Recommended summoner spells from Lolalytics */
	spells: SummonerSpellCombo[];
	/** Whether summoner spells have been applied */
	spellsApplied: boolean;
	/** Lane used to fetch current spell data — reset spells when lane changes */
	lastSpellLane: string;
	/** Lolalytics alias of the last *locked* enemy laner (drives matchup fetch) */
	lastEnemyKey: string;
	/** Display name of the locked enemy laner (used in matchup rune label) */
	vsChampName: string;
	/** Display name of the currently hovered enemy laner (no re-fetch, "?" indicator) */
	hoveredEnemyName: string;
	/** Don't retry rune fetch before this timestamp (ms) — backoff after failure */
	runeFetchFailedUntil: number;
}

type AutoRuneSettings = {
	role?: string;
	/** When true, runes are applied automatically when a champion is locked */
	autoApply?: boolean;
	/** When true, summoner spells are also applied automatically (defaults to true) */
	autoSpells?: boolean;
	/** When true (default), fetches matchup-specific runes based on enemy laner */
	matchup?: boolean;
};
