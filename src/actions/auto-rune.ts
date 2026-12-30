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
import { ChampionStats, championStats } from "../services/champion-stats";
import { getRuneIcon, getSpellIconById } from "../services/lol-icons";
import { getChampionSpells } from "../services/spell-data";
import { buildExtras } from "../services/build-extras";
import { decideLane, toLane, LaneLog, LANE_LABEL, type MyLane } from "../services/my-lane";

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

/**
 * Lane whose runes a key shows. The client's role wins; the role of the settings only fills in for it.
 * With `keepRole` (several keys, one role each) the key always shows its own role, but that lane is `sure`,
 * so applied without a tap, only when it is the one really played.
 */
function runeLane(settings: AutoRuneSettings, assigned: string, shares?: Record<string, number>): MyLane | null {
	const own = settings.keepRole ? toLane(settings.role) : null;
	if (!own) return decideLane({ assigned, setting: settings.role, shares });
	const game = decideLane({ assigned, shares });
	return { lane: own, source: "settings", sure: game?.lane === own };
}

/** Between drafts: "AUTO", "AUTO/MID" (role used when the client gives none) or "MID" (key kept on its role). */
function roleLabel(settings: AutoRuneSettings): string {
	const lane = toLane(settings.role);
	return !lane ? "AUTO" : settings.keepRole ? LANE_LABEL[lane] : `AUTO/${LANE_LABEL[lane]}`;
}

/** Name used for the managed rune page in the client */
const RUNE_PAGE_NAME = "LoL Companion";

@action({ UUID: "com.desstroct.lol-api.auto-rune" })
export class AutoRune extends SingletonAction<AutoRuneSettings> {
	private pollInterval: ReturnType<typeof setInterval> | null = null;
	/** Per-action instance state (supports multiple keys with different roles) */
	private actionStates = new Map<string, AutoRuneState>();
	/** Last champion previewed from the declared pick, to log it once */
	private lastPreview = 0;
	private pollCount = 0;
	private laneLog = new LaneLog((line) => logger.info(line));
	/** Tap vs hold on keys */
	private hold = new HoldDetector((id) => this.longPress(id));

	override onWillAppear(ev: WillAppearEvent<AutoRuneSettings>): void | Promise<void> {
		this.startPolling();
		const role = roleLabel(ev.payload.settings);
		const mode = ev.payload.settings.autoApply ? "Auto" : "Manual";
		if (ev.action.isDial()) {
			ev.action.setFeedbackLayout("layouts/auto-rune.json");
			return ev.action.setFeedback({
				title: `${mode} Rune · ${role}`,
				status_text: "",
				rune_name: "Waiting...",
				rune_info: "",
				wr_bar: { value: 0 },
			});
		}
		return ev.action.setTitle(`${mode} Rune\n${role}`);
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
				spells: [], spellsApplied: false, lastLane: "", sure: false, loading: "",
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
			this.laneLog.clear();
			let hadState = false;
			for (const s of this.actionStates.values()) {
				if (s.lastChampKey !== "") hadState = true;
				s.lastChampKey = "";
				s.lastRunes = [];
				s.selectedIndex = 0;
				s.applied = false;
				s.spells = [];
				s.spellsApplied = false;
				s.lastLane = "";
				s.loading = "";
			}
			if (hadState) {
				for (const a of this.actions) {
					const s = (await a.getSettings()) as AutoRuneSettings;
					const role = roleLabel(s);
					const mode = s.autoApply ? "Auto" : "Manual";
					if (a.isDial()) {
						await a.setFeedback({
							keystone_icon: "",
							title: { value: `${mode} Rune · ${role}`, color: "#9B59B6" },
							status_text: "",
							rune_name: { value: "Waiting...", color: "#FFFFFF" },
							rune_info: "",
							wr_bar: { value: 0 },
						});
					} else {
						await a.setImage("");
						await a.setTitle(`${mode} Rune\n${role}`);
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
		if (!me) return;

		// Before our turn the pick is only declared (championPickIntent): preview its runes then,
		// and apply nothing until the pick is locked (isLocked below needs a completed action)
		const previewId = me.championId > 0 ? me.championId : me.championPickIntent;
		if (!previewId || previewId <= 0) return;
		if (me.championId <= 0 && this.lastPreview !== previewId) {
			// Evidence for the pick-intent preview: championId was 0 and the runes still showed
			logger.info(`Pick-intent preview: championPickIntent=${me.championPickIntent} while championId=${me.championId}`);
		}
		this.lastPreview = me.championId <= 0 ? previewId : 0;

		const champKey = String(previewId);
		const champ = dataDragon.getChampionByKey(champKey);
		if (!champ) return;

		// Flatten once — reused for both our lock check and enemy lock check below
		const allActions = session.actions.flat();

		// Check if our pick is locked (completed), not just hovered
		// ARAM champions are dealt, not picked: having one is enough
		const isLocked = gameMode.isARAM() || allActions.some(
			(act) => act.actorCellId === localCell && act.type === "pick" && act.completed && act.championId > 0,
		);

		const champAlias = ChampionStats.toLolalytics(champ.id);
		const aram = gameMode.isARAM();
		// Without a role from the client, the champion can tell its lane
		const poll = ++this.pollCount;
		const shares = aram || toLane(me.assignedPosition) ? undefined : (await championStats.getLaneShares()).get(champKey);
		if (poll !== this.pollCount) return; // a newer poll, with a newer draft, goes on from here

		for (const a of this.actions) {
			const s = (await a.getSettings()) as AutoRuneSettings;
			const state = this.getState(a.id);

			const mine = aram ? null : runeLane(s, me.assignedPosition, shares);
			const lane = aram ? "aram" : mine?.lane ?? "";
			if (!aram) this.laneLog.note(a.id, mine);
			state.sure = aram || mine?.sure === true;

			// Another champion, or a role swap: everything belongs to the previous one
			const champChanged = champKey !== state.lastChampKey || lane !== state.lastLane;
			// Retry once the cooldown expires if we still have no rune data
			const shouldRetry = state.lastRunes.length === 0 && state.loading === "" && Date.now() >= state.runeFetchFailedUntil && lane !== "";

			if (!champChanged && !shouldRetry) {
				// Same champion — check auto-apply for runes AND spells
				const shouldAutoApply = s.autoApply && state.sure;
				if (isLocked && shouldAutoApply && (!state.applied || !state.spellsApplied) && state.lastRunes.length > 0) {
					await this.applyRunesForAction(a, state, s);
				}
				continue;
			}

			if (champChanged) {
				// New champion — reset everything
				state.lastChampKey = champKey;
				state.lastLane = lane;
				state.lastRunes = [];
				state.selectedIndex = 0;
				state.applied = false;
				state.spells = [];
				state.spellsApplied = false;
				state.runeFetchFailedUntil = 0;
			}

			// No lane, no runes: those of a guessed lane would look just as sure
			const message = lane === "" ? "Set role" : "Searching...";
			if (a.isDial()) {
				await a.setFeedback({
					keystone_icon: "", spell1_icon: "", spell2_icon: "",
					title: { value: champ.name, color: "#9B59B6" },
					status_text: "",
					rune_name: { value: message, color: "#FFFFFF" },
					rune_info: lane === "" ? { value: "No role given", color: "#E67E22" } : "",
					wr_bar: { value: 0 },
				});
			} else {
				await a.setImage("");
				await a.setTitle(`${champ.name}\n${message}`);
			}
			if (lane === "") {
				state.loading = "";
				continue;
			}

			const request = `${champKey}:${lane}`;
			state.loading = request;
			/** Another champion, a role swap or the end of the draft made this answer useless */
			const late = (): boolean => state.loading !== request;

			try {
				// The runes do not depend on the opponent (the endpoint returns the same pages whatever
				// the matchup), so nothing here reacts to enemy picks: reacting used to reset your
				// selected page and re-apply the runes every time an enemy locked in.
				const dataLane = lane === "aram" ? await championStats.getAramLane(champAlias) : lane;
				const runes = dataLane ? await runeData.getRecommendedRunes(champAlias, dataLane) : [];
				if (late()) continue;

				// Champion-specific spells, with lane-aware fallback.
				if (state.spells.length === 0) {
					// Current patch and lane first, the static table when there is no data
					const live = lane === "aram" ? null : (await buildExtras.get(champAlias, lane))?.spells;
					if (late()) continue;
					const champSpells = live ?? getChampionSpells(champ.id, lane);
					if (champSpells) {
						state.spells = [{ ids: champSpells, winRate: 0, pickRate: 0, games: 0, source: "most_common" as const }];
						logger.info(`Champion spells for ${champ.name} ${lane}: ${spellNames(champSpells)}`);
					} else {
						state.spells = [getDefaultSpells(lane)];
						logger.info(`Default spells for ${champ.name} ${lane}: ${spellNames(state.spells[0].ids)}`);
					}
				}

				state.lastRunes = runes;
				state.loading = "";
				if (runes.length === 0) state.runeFetchFailedUntil = Date.now() + 30_000;

				if (state.lastRunes.length > 0) {
					logger.info(`Runes for ${champ.name} ${lane}: ${state.lastRunes[0].keystoneName} (${state.lastRunes[0].winRate}%)`);

					// Auto-apply only when champion is locked
					if (isLocked && s.autoApply && state.sure) {
						await this.applyRunesForAction(a, state, s);
					}
				}

				await this.renderAction(a, state, s);
			} catch (e) {
				logger.error(`Failed to get runes: ${e}`);
				if (late()) continue;
				state.loading = "";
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
		// "Tap": automatic, but nothing confirms that this lane is the one played
		const applies = !settings.autoApply ? "Manual" : state.sure ? "Auto" : "Tap";
		const lane = toLane(state.lastLane);
		const mode = lane ? `${applies} · ${LANE_LABEL[lane]}` : applies;

		if (!rune) {
			if (a.isDial()) {
				await a.setFeedback({
					keystone_icon: "",
					title: { value: champName, color: "#9B59B6" },
					status_text: "",
					rune_name: { value: "No data", color: "#FFFFFF" },
					rune_info: lane ? LANE_LABEL[lane] : "",
					wr_bar: { value: 0 },
				});
			} else {
				await a.setImage("");
				await a.setTitle(`${champName}\nNo data${lane ? ` ${LANE_LABEL[lane]}` : ""}`);
			}
			return;
		}

		// Top = the two pages are the same; Best = highest win rate; Pop = most played
		const label = rune.identical ? "Top" : rune.source === "highest_wr" ? "Best" : "Pop";
		const pageName = rune.identical ? "Top page" : rune.source === "highest_wr" ? "Best WR" : "Popular";
		const fullyApplied = state.applied && state.spellsApplied;
		const appliedMark = fullyApplied ? " ✅" : state.applied ? " ✓" : "";
		const gamesStr = rune.games >= 1000 ? `${(rune.games / 1000).toFixed(1)}k` : `${rune.games}`;
		const barColor = state.applied ? GREEN
			: rune.winRate >= 54 ? "#2ECC71"
			: rune.winRate >= 50 ? "#F1C40F"
			: "#E74C3C";

		// Get the keystone icon for the detected rune
		const keystoneId = rune.selectedPerkIds[0];
		const keystoneImg = await getKeystoneImage(keystoneId);

		const spellIds = state.spells[0]?.ids ?? [];
		const [spell1Icon, spell2Icon] = await Promise.all([
			spellIds[0] ? getSpellIconById(spellIds[0]) : Promise.resolve(null),
			spellIds[1] ? getSpellIconById(spellIds[1]) : Promise.resolve(null),
		]);

		// The title is 88 px wide: "Aurel…·MID"
		const maxChamp = lane ? 7 : 10;
		const shortChamp = (champName.length > maxChamp ? champName.slice(0, maxChamp - 1) + "…" : champName) + (lane ? `·${LANE_LABEL[lane]}` : "");

		if (a.isDial()) {
			// Dial title + rune name turn green when applied for clear visual feedback
			const titleColor = state.applied ? GREEN : "#9B59B6";
			const nameColor = state.applied ? GREEN : "#FFFFFF";
			// ✓ once applied; before that, on the Best WR page: ▲ the gain over the popular page is real,
			// ≈ it is within the margin of error (no reason to prefer it)
			let statusLabel = state.applied ? "✓" : "";
			let statusColor = fullyApplied ? GREEN : state.applied ? "#F1C40F" : "#555555";
			if (!state.applied && applies === "Tap") {
				statusLabel = "Tap";
				statusColor = "#E67E22";
			} else if (!state.applied && rune.edge) {
				statusLabel = rune.edge === "real" ? "▲" : "≈";
				statusColor = rune.edge === "real" ? GREEN : "#888888";
			}

			await a.setFeedback({
				keystone_icon: keystoneImg ?? "",
				title: { value: shortChamp, color: titleColor },
				status_text: { value: statusLabel, color: statusColor },
				rune_name: { value: rune.keystoneName, color: nameColor },
				// "Best 53.5%·14% play": which page, its win rate, and how many play it
				rune_info: rune.thin ? { value: `LOW DATA·${gamesStr}g`, color: "#E67E22" } : { value: `${label} ${rune.winRate}%·${rune.pickRate !== undefined ? `${Math.round(rune.pickRate)}% play` : `${gamesStr}g`}`, color: "#AAAAAA" },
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
			// Which page is shown matters now that a hold switches it
			await a.setTitle(`${champName}${appliedMark}\n${rune.thin ? "LOW DATA" : pageName}\n${mode}`);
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
	/** Lane of the runes and spells: "aram", or "" when unknown. A change reloads both */
	lastLane: string;
	/** The lane is confirmed: automatic application is allowed */
	sure: boolean;
	/** Champion and lane being loaded; an answer for anything else is dropped */
	loading: string;
	/** Don't retry rune fetch before this timestamp (ms) — backoff after failure */
	runeFetchFailedUntil: number;
}

type AutoRuneSettings = {
	/** Used when the client gives no role; "auto" = none */
	role?: string;
	/** Always show the runes of `role` on this key: for several keys with one role each */
	keepRole?: boolean;
	/** When true, runes are applied automatically when a champion is locked */
	autoApply?: boolean;
	/** When true, summoner spells are also applied automatically (defaults to true) */
	autoSpells?: boolean;
};
