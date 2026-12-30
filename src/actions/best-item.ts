import {
	action,
	DialDownEvent,
	DialRotateEvent,
	DialUpEvent,
	KeyDownEvent,
	KeyUpEvent,
	SingletonAction,
	WillAppearEvent,
	WillDisappearEvent,
} from "@elgato/streamdeck";
import streamDeck from "@elgato/streamdeck";
import type { GamePlayer } from "../types/lol";
import { gameClient } from "../services/game-client";
import { gameMode } from "../services/game-mode";
import { itemBuilds, ItemBuilds } from "../services/item-builds";
import type { ItemBuild } from "../services/item-builds";
import { dataDragon } from "../services/data-dragon";
import { getItemIcon, prefetchItemIcons } from "../services/lol-icons";
import { HoldDetector } from "../services/hold";
import { flagPref, getPref } from "../services/prefs";
import { assessGameState, adaptOrderToState, type GameState } from "../services/game-state";
import { cachedUniverse, itemPopularity, mergePlan, planPath, PATH_MAX_DEPTH, type PathStep } from "../services/item-paths";
import { suggest, placeItem, NEED_TAG, type Suggestion } from "../services/situational";
import { boughtAs, withoutExclusive, wrongStyle } from "../services/item-rules";
import { itemLookups, readEnemyNeeds } from "../services/enemy-needs";
import { championStats } from "../services/champion-stats";
import { countItems, itemProgress, type ItemInfoOf } from "../services/item-progress";
import { detectBuildStyle } from "../services/build-style";
import { decideLane, laneMemory, toLane, LaneLog } from "../services/my-lane";

const logger = streamDeck.logger.createScope("BestItem");

/**
 * Get the set of tier-2 boots IDs from DDragon.
 * Dynamic — automatically picks up new boots (Gluttonous Greaves, Ghostcrawlers, etc.)
 * without code changes when a new patch adds or removes boots items.
 */
function getTier2Boots(): Set<number> {
	return dataDragon.getTier2BootsIds();
}

/** Per-action instance state for BestItem */
interface BestItemState {
	currentBuild: ItemBuild | null;
	currentChampion: string | null;
	currentLane: string | null;
	currentStyle: "ap" | "ad" | null;
	/** The style is only guessed from the runes */
	weakStyle: boolean;
	/** -1 = auto (next item), 0 = starting items, 1..N = build item at index N-1 */
	browseIndex: number;
	/** True once the auto-transition from slot 0 → auto has fired (prevents re-triggering) */
	autoTransitioned: boolean;
}

/**
 * Best Item action — recommends the next item to buy based on live game data.
 *
 * Key display: item icon + name + cost
 * Dial display: item icon, name, cost, gold progress bar, BUY/SAVE status
 * Dial rotate: slot 0 = starting items, slots 1–N = full build items
 */
@action({ UUID: "com.desstroct.lol-api.best-item" })
export class BestItem extends SingletonAction {
	private pollInterval: ReturnType<typeof setInterval> | null = null;
	/** Per-action instance state for dial browsing and build data */
	private actionStates = new Map<string, BestItemState>();
	/** Tap vs hold on keys and the dial push */
	private hold = new HoldDetector((id) => this.backToAuto(id));
	private buildPromise: Promise<ItemBuild | null> | null = null;
	/** Champion, lane and style `buildPromise` is loading */
	private buildRequest = "";
	private pollCount = 0;
	private laneLog = new LaneLog((line) => logger.info(line));
	/** Cooldown after a failed build fetch (stop infinite retry spam) */
	private buildFailedUntil = 0;
	/** How the game is going; kept between polls for the hysteresis */
	private gameState: GameState = "even";
	/** Last logged build decision, so the log gets a line per change and not one per poll */
	private lastDecision = "";

	override onWillAppear(ev: WillAppearEvent): void | Promise<void> {
		this.startPolling();
		if (ev.action.isDial()) {
			ev.action.setFeedbackLayout("layouts/best-item.json");
			return ev.action.setFeedback({
				title: "BEST ITEM",
				item_name: "Waiting...",
				cost_text: "",
				gold_bar: { value: 0 },
				status_text: "",
			});
		}
		return ev.action.setTitle("Best Item\nWaiting...");
	}

	override onWillDisappear(ev: WillDisappearEvent): void | Promise<void> {
		this.actionStates.delete(ev.action.id);
		this.hold.cancel(ev.action.id);
		if (this.actions.length === 0) {
			this.stopPolling();
			this.buildFailedUntil = 0;
		}
	}

	override onDialRotate(ev: DialRotateEvent): void | Promise<void> {
		this.stepBrowse(ev.action.id, ev.payload.ticks > 0 ? 1 : -1);
	}

	/**
	 * Key: tap steps forward through the build (a key has no dial to rotate),
	 * hold (0.5s) goes back to "next item to buy". The dial push does the same:
	 * tap refreshes, hold returns to the automatic view.
	 */
	override onKeyDown(ev: KeyDownEvent): void {
		this.hold.down(ev.action.id);
	}

	override onKeyUp(ev: KeyUpEvent): void {
		if (this.hold.up(ev.action.id)) this.stepBrowse(ev.action.id, 1);
	}

	override onDialDown(ev: DialDownEvent): void {
		this.hold.down(ev.action.id);
	}

	override onDialUp(ev: DialUpEvent): void {
		if (this.hold.up(ev.action.id)) {
			this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`));
		}
	}

	/** Hold: leave browse mode and show the next item to buy again. */
	private backToAuto(actionId: string): void {
		this.getState(actionId).browseIndex = -1;
		const a = this.actions.find((x) => x.id === actionId);
		if (a?.isKey()) a.showOk().catch(() => {});
		this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`));
	}

	/** Move the browse cursor one slot; -1 is the automatic "next item" view. */
	private stepBrowse(actionId: string, dir: 1 | -1): void {
		const state = this.getState(actionId);
		if (!state.currentBuild || state.currentBuild.fullBuild.length === 0) return;

		const len = state.currentBuild.fullBuild.length;
		const isSupport = state.currentLane === "support";
		// Support: skip slot 0 (starting items are always the same)
		// Non-support: slot 0 = starting items, slots 1..len = build items
		const minSlot = isSupport ? 1 : 0;
		if (state.browseIndex === -1) {
			// Exiting auto mode
			state.browseIndex = dir > 0 ? minSlot : len;
		} else {
			state.browseIndex += dir;
			if (state.browseIndex > len) state.browseIndex = minSlot;
			if (state.browseIndex < minSlot) state.browseIndex = len;
		}

		this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`));
	}

	private getState(actionId: string): BestItemState {
		let s = this.actionStates.get(actionId);
		if (!s) {
			s = { currentBuild: null, currentChampion: null, currentLane: null, currentStyle: null, weakStyle: false, browseIndex: 0, autoTransitioned: false };
			this.actionStates.set(actionId, s);
		}
		return s;
	}

	private startPolling(): void {
		this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`));
		if (this.pollInterval) return;
		this.pollInterval = setInterval(() => this.updateAll().catch((e) => logger.error(`updateAll error: ${e}`)), 2000);
	}

	private stopPolling(): void {
		if (this.pollInterval) {
			clearInterval(this.pollInterval);
			this.pollInterval = null;
		}
	}

	/**
	 * Lane of the local player: the one shown by the game, else the one of the champ select, else the role
	 * chosen in Smart Pick or the lane this champion is clearly played in. Null rather than a guess.
	 */
	private async findLane(me: GamePlayer): Promise<string | null> {
		const champKey = dataDragon.getChampionByName(me.championName)?.key;
		const remembered = laneMemory.recall(champKey);
		const needsHelp = !toLane(me.position) && !remembered;
		const mine = decideLane({
			assigned: me.position,
			remembered,
			setting: needsHelp ? await getPref("smartPickRole") : null,
			shares: needsHelp && champKey ? (await championStats.getLaneShares()).get(champKey) : undefined,
		});
		this.laneLog.note("game", mine);
		return mine?.lane ?? null;
	}

	/** Replace what is on screen by a message, without any item left beside it. */
	private async showMessage(text: string, hint: string, keyTitle: string): Promise<void> {
		for (const a of this.actions) {
			if (a.isDial()) {
				await a.setFeedback({ item_icon: "", title: { value: "BEST ITEM", color: "#FFD700" }, item_name: text, cost_text: "", gold_bar: { value: 0 }, status_text: hint });
			} else {
				await a.setImage("");
				await a.setTitle(keyTitle);
			}
		}
	}

	private async updateAll(): Promise<void> {
		const allData = await gameClient.getAllData();

		// ── No game running ──
		if (!allData) {
			// Reset state for next game
			this.buildFailedUntil = 0;
			this.laneLog.clear();
			this.gameState = "even";
			for (const s of this.actionStates.values()) {
				if (s.currentChampion) {
					s.currentChampion = null;
					s.currentLane = null;
					s.currentBuild = null;
					s.browseIndex = 0;
					s.autoTransitioned = false;
				}
			}

			for (const a of this.actions) {
				if (a.isDial()) {
					await a.setFeedback({
						item_icon: "",
						title: "BEST ITEM",
						item_name: "No game",
						cost_text: "",
						gold_bar: { value: 0 },
						status_text: "",
					});
				} else {
					await a.setImage("");
					await a.setTitle("Best Item\nNo game");
				}
			}
			return;
		}

		// ── Find active player ──
		const me = gameClient.findMe(allData);

		if (!me) {
			for (const a of this.actions) {
				if (a.isDial()) {
					await a.setFeedback({ item_name: "Player?", cost_text: "", status_text: "" });
				} else {
					await a.setTitle("Best Item\n?");
				}
			}
			return;
		}

		// Other maps, other items: a Summoner's Rift build would be wrong there
		if (gameMode.isArena()) return this.showMessage("N/A in Arena", "", "Best Item\nN/A Arena");

		// DataDragon needed for alias lookup, patch version, and item names.
		// On plugin restart it may still be initializing — skip until ready.
		if (!dataDragon.isReady()) return;

		// ── Fetch build if not loaded yet (shared across instances — same champion) ──
		const champName = me.championName;

		// Guard: if champion name isn't available yet (loading screen), skip
		if (!champName || champName === "") {
			logger.debug("Champion name not available yet, skipping build fetch");
			return;
		}

		const poll = ++this.pollCount;
		const lane = gameMode.isARAM() ? "aram" : await this.findLane(me);
		if (poll !== this.pollCount) return; // a newer poll goes on from here
		if (!lane) {
			// The items of a guessed lane would look just as sure
			for (const s of this.actionStates.values()) {
				s.currentChampion = null;
				s.currentLane = null;
				s.currentBuild = null;
			}
			return this.showMessage("Role unknown", "Set it in Smart Pick", "Best Item\nRole ?");
		}

		// Detect AP/AD style from items the player already owns, with rune fallback
		// activePlayer may be null briefly during game startup — skip until it's ready
		if (!allData.activePlayer) return;
		// Rune trees can still be absent for a few ticks after the game starts —
		// fall back to item-only detection instead of crashing the poll loop
		const fullRunes = allData.activePlayer.fullRunes;
		const myItems = me.items.map((i) => ({ ...i, itemID: boughtAs(i.itemID) }));
		const { style: detectedStyle, weak: weakStyle } = detectBuildStyle(
			myItems,
			fullRunes?.primaryRuneTree?.id ?? 0,
			fullRunes?.secondaryRuneTree?.id ?? 0,
			itemLookups.tagsOf,
			itemLookups.costOf,
		);
		// Magical Footwear gives free boots later and forbids buying any before that
		const waitsForBoots = (fullRunes?.generalRunes ?? []).some((r) => r.id === MAGICAL_FOOTWEAR)
			&& !myItems.some((i) => itemLookups.tagsOf(i.itemID).includes("Boots"));
		const ownedCounts = countItems(myItems);

		// Detect enemy team's damage type from their actual in-game items
		const enemies = allData.allPlayers.filter(p => p.team !== me.team);
		const enemyType = detectEnemyDamageType(enemies);

		// How the game is going, from the public scoreboard (see game-state.ts)
		const assessed = assessGameState(me, allData.allPlayers, allData.gameData?.gameTime ?? 0, this.gameState);
		if (assessed.state !== this.gameState) {
			logger.info(`Game state ${this.gameState} -> ${assessed.state} (score ${assessed.score}, ${Math.round((allData.gameData?.gameTime ?? 0) / 60)} min)`);
		}
		this.gameState = assessed.state;

		for (const a of this.actions) {
			const state = this.getState(a.id);

			const champChanged = champName !== state.currentChampion || lane !== state.currentLane;
			const styleChanged = detectedStyle !== state.currentStyle || weakStyle !== state.weakStyle;
			// A build on its way for another champion, lane or style must not be taken for this one
			const request = `${champName}:${lane}:${detectedStyle}:${weakStyle}`;
			const needsFetch = champChanged || styleChanged || (!state.currentBuild && !(this.buildPromise && this.buildRequest === request));

			if (needsFetch) {
				state.currentChampion = champName;
				state.currentLane = lane;
				state.currentStyle = detectedStyle;
				state.weakStyle = weakStyle;
				// Only hard-reset the build on a champion/lane change.
				// On style change or missing build, keep the existing build visible while re-fetching.
				if (champChanged) {
					state.currentBuild = null;
					state.autoTransitioned = false;
					// Support always starts on auto (next item) — starter is always the same.
					// ARAM too: the lane starters do not apply there.
					state.browseIndex = lane === "support" || lane === "aram" ? -1 : 0;
				}

				// Cooldown: skip refetch if we recently failed (15s) — but always retry on a champion, lane or style change
				if (!styleChanged && !champChanged && Date.now() < this.buildFailedUntil) {
					if (!state.currentBuild) continue; // nothing to show — skip render too
					// else: fall through to render the existing build
				} else if (!this.buildPromise || this.buildRequest !== request) {
					this.buildRequest = request;

					const alias = ItemBuilds.toAlias(champName);
					const dataLane = lane === "aram" ? championStats.getAramLane(alias) : Promise.resolve<string | null>(lane);
					this.buildPromise = dataLane.then((l) => (l ? itemBuilds.getBuild(alias, l, detectedStyle ?? undefined, weakStyle) : null)).catch((e) => {
						logger.error(`Failed to fetch build: ${e}`);
						return null;
					});
					// Only show "Loading..." when there is nothing to display yet
					if (!state.currentBuild) {
						if (a.isDial()) {
							await a.setFeedback({ item_icon: "", item_name: "Loading build...", cost_text: "", status_text: "" });
						} else {
							await a.setImage("");
							await a.setTitle("Best Item\nLoading...");
						}
					}
				}

				const loading = this.buildRequest === request ? this.buildPromise : null;
				if (loading) {
					try {
						const build = await loading;
						if (this.buildRequest !== request) continue; // the lane or the style changed meanwhile

						if (build) {
							// Distribute build — start on starting items (except support)
							for (const s of this.actionStates.values()) {
								if (s.currentChampion === champName && s.currentLane === lane && s.currentStyle === detectedStyle && s.weakStyle === weakStyle) {
									s.currentBuild = build;
									s.autoTransitioned = false;
									s.browseIndex = lane === "support" || lane === "aram" ? -1 : 0;
								}
							}
							prefetchItemIcons([...build.startingItems, ...build.fullBuild]);
						} else {
							this.buildFailedUntil = Date.now() + 15_000; // retry in 15s
							// Only show "No data" if there is no fallback build to render
							if (!state.currentBuild) {
								if (a.isDial()) {
									await a.setFeedback({ item_name: "No data", cost_text: "", status_text: "" });
								} else {
									await a.setTitle("Best Item\nNo data");
								}
							}
						}
					} finally {
						if (this.buildPromise === loading) this.buildPromise = null;
					}
				}
			}

			if (!state.currentBuild || state.currentBuild.fullBuild.length === 0) continue;

			// ── Determine which item to display ──
			// The style the build really follows (a rune guess can be refused, see build-style.ts)
			const style = state.currentBuild.style ?? null;
			const playerItemIds = new Set(myItems.map((i) => i.itemID));
			const playerGold = allData.activePlayer.currentGold;

			// Adapt boots to enemy damage type when player hasn't bought boots yet
			// Conditional path: the next items follow what is actually owned (see item-paths.ts)
			const plan = flagPref("conditionalItems") ? planBuild(state.currentBuild, style, playerItemIds) : null;
			const rawBuild = withoutExclusive(
				plan ? plan.build : state.currentBuild.fullBuild,
				[...playerItemIds],
				(id) => isItemOwned(id, playerItemIds),
				spareItems(state.currentBuild, style),
			);
			const planShare = new Map((plan?.steps ?? []).map((s) => [s.item, s.share] as const));
			const playerHasBoots = [...playerItemIds].some((id) => getTier2Boots().has(id));
			const bootsAdapted = (!playerHasBoots && enemyType)
				? adaptBootsToEnemy(rawBuild, enemyType, state.currentBuild.boots ?? {})
				: rawBuild;

			// Behind: bring a defensive item already in the build forward (can be switched off)
			const order = flagPref("adaptiveItems")
				? adaptOrderToState(bootsAdapted, this.gameState, {
					isOwned: (id) => isItemOwned(id, playerItemIds),
					tagsOf: (id) => dataDragon.getItem(String(id))?.tags ?? [],
					isBoots: (id) => dataDragon.isBootsItem(id),
					enemyType,
				})
				: { build: bootsAdapted, changed: false };
			// Situational item against what the enemy team owns (can be switched off)
			const situation = flagPref("situationalItems")
				? planSituational(state.currentBuild, style, order.build, playerItemIds, enemies)
				: null;
			const build = situation ? situation.build : order.build;

			// One log line whenever the way the build was decided changes: lets one game show which
			// parts (path, safe reorder, situational swap) really fired
			const decision = [
				`${state.currentChampion}${style ? ` ${style.toUpperCase()}` : ""}`,
				plan ? `path(${plan.steps.length} steps)` : state.currentBuild.paths ? "fixed(no plan)" : "fixed(no path data)",
				`state=${this.gameState}`,
				order.changed ? "safe" : null,
				situation ? `situational=${situation.need}(${situation.who.join(",")}):${dataDragon.getItemName(situation.item)}` : null,
			].filter(Boolean).join(" ");
			if (decision !== this.lastDecision) {
				this.lastDecision = decision;
				logger.info(`Build decision: ${decision}`);
			}

			const styleLabel = style ? ` · ${style.toUpperCase()}` : "";
			// Said on every view: a build from a handful of games must not look like a sure one
			const thin = state.currentBuild.thin === true;

			// ── Starting items: auto-transition to build once player buys (one-shot) ──
			if (state.browseIndex === 0 && !state.autoTransitioned) {
				const hasAnyItem = myItems.some((i) => itemLookups.costOf(i.itemID) > 0); // the free trinket is there from the start
				if (hasAnyItem) {
					state.browseIndex = -1;
					state.autoTransitioned = true;
				}
			}

			if (state.browseIndex === 0) {
				const startItems = state.currentBuild.startingItems;
				if (startItems.length > 0) {
					const firstName = dataDragon.getItemName(startItems[0]);
					const firstIcon = await getItemIcon(startItems[0]);
					const totalCost = startItems.reduce((sum, id) => sum + dataDragon.getItemCost(id), 0);
					if (a.isDial()) {
						const secondName = startItems.length > 1 ? dataDragon.getItemName(startItems[1]) : "";
						await a.setFeedback({
							item_icon: firstIcon ?? "",
							title: thin ? { value: "STARTING·LOW DATA", color: "#E67E22" } : { value: `STARTING${styleLabel}`, color: "#FFD700" },
							item_name: truncate(firstName, 18),
							cost_text: startItems.length > 1 ? `+ ${truncate(secondName, 14)}` : "",
							gold_bar: { value: 0, bar_fill_c: "#888888" },
							status_text: `~${formatGold(totalCost)}g`,
						});
					} else {
						const icons = await Promise.all(startItems.slice(0, 3).map((id) => getItemIcon(id)));
						const names = startItems.slice(0, 3).map((id) => dataDragon.getItemName(id));
						await a.setImage(composeStartingItemsKey(icons, names, totalCost));
						await a.setTitle(thin ? "LOW DATA" : "");
					}
				}
				continue;
			}

			let displayItemId: number;
			let displayItemIdx = 0;
			let displaySlotLabel: string;
			let isNextToBuy: boolean;

			if (state.browseIndex >= 1 && state.browseIndex <= build.length) {
				// ── Browse mode: slot N maps to build[N-1] ──
				displayItemIdx = state.browseIndex - 1;
				displayItemId = build[displayItemIdx];
				displaySlotLabel = slotLabel(
					`ITEM ${displayItemIdx + 1}/${build.length}`,
					style,
					situation && displayItemId === situation.item ? NEED_TAG[situation.need] : order.changed ? "SAFE" : null,
				);
				isNextToBuy = false;
			} else {
				// ── Auto mode: find next item to buy ──
				let nextIdx = this.findNextItemIndex(build, playerItemIds, waitsForBoots);
				if (nextIdx === -1 && waitsForBoots) nextIdx = this.findNextItemIndex(build, playerItemIds, false);

				if (nextIdx === -1) {
					// Full build complete!
					if (a.isDial()) {
						await a.setFeedback({
							item_icon: "",
							title: "BUILD",
							item_name: "Complete!",
							cost_text: `${formatGold(playerGold)}g`,
							gold_bar: { value: 100, bar_fill_c: "#2ECC71" },
							status_text: "Full build ✓",
						});
					} else {
						await a.setImage(composeBuildCompleteKey(build.length));
						await a.setTitle("");
					}
					continue;
				}

				displayItemId = build[nextIdx];
				displayItemIdx = nextIdx;
				// The share only means something while the planned item is the one shown
				const share = order.changed ? undefined : planShare.get(displayItemId);
				displaySlotLabel = slotLabel(
					`NEXT ${nextIdx + 1}/${build.length}`,
					style,
					situation && displayItemId === situation.item
						? NEED_TAG[situation.need]
						: order.changed ? "SAFE" : share !== undefined ? `${Math.round(share * 100)}%` : null,
				);
				isNextToBuy = true;
			}

			// ── Get item info ──
			const itemName = dataDragon.getItemName(displayItemId);
			const fullCost = dataDragon.getItemCost(displayItemId);
			const progress = itemProgress(displayItemId, ownedCounts, playerGold, itemInfo);
			// What is left to pay: owned components are deducted
			const itemCost = progress.remaining;
			const itemIcon = await getItemIcon(displayItemId);

			const canAfford = playerGold >= itemCost;
			const owned = isItemOwned(displayItemId, playerItemIds);

			// Gold progress towards item (0-100%)
			const goldProgress = fullCost > 0
				? Math.max(0, Math.min(100, Math.round(((fullCost - itemCost + playerGold) / fullCost) * 100)))
				: 100;

			// Component names — shown in browse mode instead of redundant cost info
			let componentStr = getComponentDisplay(displayItemId);

			// Status text
			let statusText: string;
			let barColor: string;
			if (owned) {
				statusText = "Owned ✓";
				barColor = "#2ECC71";
			} else if (canAfford && isNextToBuy) {
				statusText = "BUY NOW!";
				barColor = "#2ECC71";
			} else if (isNextToBuy) {
				// Can't afford the full item — recommend the best component
				// purchasable right now (the real "what do I buy on this recall")
				const comp = progress.component;
				if (comp) {
					const compName = dataDragon.getItemName(comp.id);
					statusText = `Now: ${truncate(compName, 11)} ${formatGold(comp.cost)}g`;
					barColor = "#3498DB";
					componentStr = `Now: ${truncate(compName, 14)}`;
				} else {
					const needed = itemCost - playerGold;
					statusText = `Need ${formatGold(needed)}g`;
					barColor = "#F1C40F";
				}
			} else {
				statusText = componentStr || `${formatGold(itemCost)}g`;
				barColor = "#888888";
			}

			const costText = `${formatGold(itemCost)}g | ${formatGold(playerGold)}g`;

			if (a.isDial()) {
				await a.setFeedback({
					item_icon: itemIcon ?? "",
					title: thin ? { value: `${displaySlotLabel.split("·")[0]}·LOW DATA`, color: "#E67E22" } : { value: displaySlotLabel, color: "#FFD700" },
					item_name: truncate(itemName, 18),
					cost_text: costText,
					gold_bar: {
						value: owned ? 100 : goldProgress,
						bar_fill_c: barColor,
					},
					status_text: statusText,
				});
			} else {
				await a.setImage(composeItemKey(itemIcon, itemName, playerGold, itemCost, canAfford, isNextToBuy, owned, build, playerItemIds, displayItemIdx, componentStr));
				await a.setTitle(thin ? "LOW DATA" : "");
			}
		}
	}

	private findNextItemIndex(build: number[], playerItemIds: Set<number>, skipBoots: boolean): number {
		for (let i = 0; i < build.length; i++) {
			if (skipBoots && dataDragon.isBootsItem(build[i])) continue;
			if (!isItemOwned(build[i], playerItemIds)) return i;
		}
		return -1;
	}
}

// ── Helpers ──

/**
 * Count AP vs AD items across the enemy team to detect their damage type.
 * Requires at least 3 tagged items total before returning a signal.
 */
function detectEnemyDamageType(enemies: GamePlayer[]): "ap" | "ad" | null {
	let ap = 0, ad = 0;
	for (const enemy of enemies) {
		for (const item of enemy.items) {
			const tags = dataDragon.getItem(String(item.itemID))?.tags ?? [];
			if (tags.includes("SpellDamage")) ap++;
			if (tags.includes("Damage")) ad++;
		}
	}
	const total = ap + ad;
	if (total < 3) return null;
	if (ap >= ad * 1.5) return "ap";
	if (ad >= ap * 1.5) return "ad";
	return null;
}

/** Magical Footwear rune */
const MAGICAL_FOOTWEAR = 8304;
/** Under this share of the champion's games, boots are not a choice they make (Steelcaps on Jinx: 0.7%). */
const MIN_BOOTS_SHARE = 0.05;

const itemInfo: ItemInfoOf = (id) => {
	const item = dataDragon.getItem(String(id));
	return item && {
		from: (item.from ?? []).map(Number),
		combine: item.gold.base,
		total: item.gold.total,
		purchasable: item.gold.purchasable,
	} || null;
};

/**
 * Dial title: "NEXT 3/6·AP·63%". The title row fits about 18 characters, so the
 * parts are joined tightly and only the ones that apply are shown.
 */
function slotLabel(base: string, style: "ap" | "ad" | null, tag: string | null): string {
	return [base, style ? style.toUpperCase() : null, tag].filter((p): p is string => p !== null).join("·");
}

/** AP / AD / generic from Data Dragon tags, same rule as the rest of the app. */
function classifyItems(items: number[]): "ap" | "ad" | "generic" {
	let ap = 0, ad = 0;
	for (const id of items) {
		const tags = dataDragon.getItem(String(id))?.tags ?? [];
		if (tags.includes("SpellDamage")) ap++;
		if (tags.includes("Damage")) ad++;
	}
	return ap > ad ? "ap" : ad > ap ? "ad" : "generic";
}

/**
 * Build the item list from what the player actually owns: the owned items of the
 * champion's item pool, the most played continuation from there (item-paths.ts),
 * boots at their usual slot, and the fixed build to fill what the data cannot
 * answer. Null when there is no path data or too little of it, so the caller
 * keeps the fixed build.
 */
function planBuild(
	current: ItemBuild,
	style: "ap" | "ad" | null,
	playerItemIds: Set<number>,
): { build: number[]; steps: PathStep[] } | null {
	const data = current.paths;
	if (!data) return null;

	const universe = cachedUniverse(data);
	const owned = [...playerItemIds].filter((id) => universe.has(id) && !dataDragon.isBootsItem(id));
	const steps = planPath(data, owned, PATH_MAX_DEPTH, { classify: classifyItems, style });
	if (steps.length === 0) return null;

	const boots = current.fullBuild.find((id) => dataDragon.isBootsItem(id)) ?? data.boots[0] ?? null;
	const build = mergePlan(current.fullBuild, owned, steps, boots, data.bootsSlot, (id) => dataDragon.isBootsItem(id));
	return { build, steps };
}

/**
 * Anti-heal / penetration from what the enemy team owns (public). Only items from this
 * champion's own pool are suggested, and nothing when an owned item already answers the
 * need; see situational.ts.
 */
function planSituational(
	current: ItemBuild,
	style: "ap" | "ad" | null,
	base: number[],
	playerItemIds: Set<number>,
	enemies: GamePlayer[],
): (Suggestion & { build: number[] }) | null {
	const data = current.paths;
	if (!data) return null;

	const pick = suggest(readEnemyNeeds(enemies), itemPopularity(data), [...playerItemIds], style, itemLookups);
	if (!pick) return null;

	const placed = placeItem(base, pick.item, (id) => isItemOwned(id, playerItemIds), (id) => dataDragon.isBootsItem(id));
	return placed ? { ...pick, build: placed } : null;
}

/** The champion's items of this style, most played first. */
function spareItems(current: ItemBuild, style: "ap" | "ad" | null): number[] {
	if (!current.paths) return [];
	return [...itemPopularity(current.paths)]
		.sort((a, b) => b[1] - a[1])
		.map(([id]) => id)
		.filter((id) => !dataDragon.isBootsItem(id) && !wrongStyle(itemLookups.tagsOf(id), style));
}

/** Swap the boots slot to counter the enemy's dominant damage type. */
function adaptBootsToEnemy(fullBuild: number[], enemyType: "ap" | "ad", played: Record<string, number>): number[] {
	const defBoots = dataDragon.getDefensiveBootsId(enemyType === "ap" ? "ap" : "ad");
	if (!defBoots || (played[defBoots] ?? 0) < MIN_BOOTS_SHARE) return fullBuild;
	const adapted = [...fullBuild];
	const bootsIdx = adapted.findIndex(id => getTier2Boots().has(id));
	if (bootsIdx === -1) return adapted;
	adapted[bootsIdx] = defBoots;
	return adapted;
}

function isItemOwned(itemId: number, playerItemIds: Set<number>): boolean {
	if (playerItemIds.has(itemId)) return true;
	if (getTier2Boots().has(itemId)) {
		for (const bootId of getTier2Boots()) {
			if (playerItemIds.has(bootId)) return true;
		}
	}
	return false;
}

/** Short string listing the component items for a given item (e.g., "Dirk + Long Sword"). */
function getComponentDisplay(itemId: number): string {
	const comps = dataDragon.getItemComponents(itemId);
	if (comps.length === 0) return "";
	return comps.slice(0, 2).map(id => truncate(dataDragon.getItemName(id), 11)).join(" + ");
}

function escapeXml(str: string): string {
	return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function composeStartingItemsKey(
	icons: (string | null)[],
	names: string[],
	totalCost: number,
): string {
	const S = 144;
	const cr = 12;
	const GOLD_C = '#C89B3C';
	const BLUE = '#3498DB';

	const count = Math.min(icons.length, 3);
	const iconSize = count === 1 ? 80 : count === 2 ? 58 : 40;
	const gap = 8;
	const totalW = count * iconSize + (count - 1) * gap;
	const startX = Math.round((S - totalW) / 2);
	const iconY = 24;

	let itemsSvg = '';
	for (let i = 0; i < count; i++) {
		const x = startX + i * (iconSize + gap);
		if (icons[i]) {
			itemsSvg += `<clipPath id="si${i}"><rect x="${x}" y="${iconY}" width="${iconSize}" height="${iconSize}" rx="6"/></clipPath>
			<image href="${icons[i]}" x="${x}" y="${iconY}" width="${iconSize}" height="${iconSize}" clip-path="url(#si${i})"/>`;
		} else {
			itemsSvg += `<rect x="${x}" y="${iconY}" width="${iconSize}" height="${iconSize}" rx="6" fill="#1a2a3a"/>`;
		}
		const cx = x + Math.round(iconSize / 2);
		const nameY = iconY + iconSize + 12;
		itemsSvg += `<text x="${cx}" y="${nameY}" font-size="9" fill="#CCCCCC" text-anchor="middle" font-family="sans-serif">${escapeXml(truncate(names[i] ?? "", 10))}</text>`;
	}

	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}">
		<rect width="${S}" height="${S}" rx="${cr}" fill="#0A1428"/>
		<rect x="3" y="3" width="${S - 6}" height="${S - 6}" rx="${cr - 2}" fill="none" stroke="${BLUE}" stroke-width="3"/>
		<text x="${S / 2}" y="16" font-size="10" fill="${BLUE}" text-anchor="middle" font-family="sans-serif" font-weight="600">STARTING</text>
		${itemsSvg}
		<text x="${S / 2}" y="136" font-size="10" fill="${GOLD_C}" text-anchor="middle" font-family="sans-serif">~${formatGold(totalCost)}g</text>
	</svg>`;

	return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

function composeItemKey(
	itemIcon: string | null,
	itemName: string,
	playerGold: number,
	itemCost: number,
	canAfford: boolean,
	isNextToBuy: boolean,
	owned: boolean,
	build: number[],
	playerItemIds: Set<number>,
	currentIdx: number,
	componentStr: string,
): string {
	const S = 144;
	const cr = 12;
	const GREEN = '#2ECC71';
	const GOLD_C = '#C89B3C';

	let borderColor: string;
	let glowColor = '';
	if (owned) {
		borderColor = GREEN;
	} else if (canAfford && isNextToBuy) {
		borderColor = GREEN;
		glowColor = GREEN;
	} else if (isNextToBuy) {
		const progress = itemCost > 0 ? playerGold / itemCost : 0;
		borderColor = progress >= 0.75 ? GOLD_C : '#555555';
	} else {
		borderColor = '#333333';
	}

	let statusText: string;
	let statusColor: string;
	if (owned) {
		statusText = 'Owned ✓';
		statusColor = GREEN;
	} else if (canAfford && isNextToBuy) {
		statusText = 'BUY NOW!';
		statusColor = GREEN;
	} else if (isNextToBuy) {
		// componentStr carries "Now: <component>" when a component is affordable
		if (componentStr.startsWith("Now: ")) {
			statusText = componentStr;
			statusColor = '#3498DB';
		} else {
			statusText = `Need ${formatGold(itemCost - playerGold)}g`;
			statusColor = GOLD_C;
		}
	} else {
		statusText = componentStr || `${formatGold(itemCost)}g`;
		statusColor = '#AAAAAA';
	}

	const glowSvg = glowColor
		? `<defs><radialGradient id="gl" cx="50%" cy="40%" r="60%">
			<stop offset="0%" stop-color="${glowColor}" stop-opacity="0.3"/>
			<stop offset="100%" stop-color="${glowColor}" stop-opacity="0"/>
		   </radialGradient></defs>
		   <rect x="4" y="4" width="${S - 8}" height="${S - 8}" rx="8" fill="url(#gl)"/>`
		: '';

	const iconSvg = itemIcon
		? `<clipPath id="ic"><rect x="28" y="6" width="88" height="86" rx="8"/></clipPath>
		   <image href="${itemIcon}" x="28" y="6" width="88" height="86" clip-path="url(#ic)"/>`
		: `<rect x="28" y="6" width="88" height="86" rx="8" fill="#1a2a3a"/>
		   <text x="72" y="57" font-size="32" text-anchor="middle" font-family="sans-serif" fill="#444">?</text>`;

	const dotCount = Math.min(build.length, 6);
	const dotR = 4;
	const spacing = 14;
	const totalW = (dotCount - 1) * spacing + dotR * 2;
	const startX = Math.round((S - totalW) / 2) + dotR;
	const dotY = 122;

	let dots = '';
	for (let i = 0; i < dotCount; i++) {
		const cx = startX + i * spacing;
		const slotOwned = isItemOwned(build[i], playerItemIds);
		const isCurrent = i === currentIdx;
		if (slotOwned) {
			dots += `<circle cx="${cx}" cy="${dotY}" r="${dotR}" fill="${GREEN}"/>`;
		} else if (isCurrent) {
			dots += `<circle cx="${cx}" cy="${dotY}" r="${dotR + 1}" fill="${GOLD_C}"/>`;
		} else {
			dots += `<circle cx="${cx}" cy="${dotY}" r="${dotR}" fill="none" stroke="#555555" stroke-width="1.5"/>`;
		}
	}

	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}">
		<rect width="${S}" height="${S}" rx="${cr}" fill="#0A1428"/>
		${glowSvg}
		${iconSvg}
		<rect x="3" y="3" width="${S - 6}" height="${S - 6}" rx="${cr - 2}" fill="none" stroke="${borderColor}" stroke-width="3"/>
		<text x="${S / 2}" y="106" font-size="11" fill="white" text-anchor="middle" font-family="sans-serif">${escapeXml(truncate(itemName, 14))}</text>
		${dots}
		<text x="${S / 2}" y="139" font-size="10" fill="${statusColor}" text-anchor="middle" font-family="sans-serif">${escapeXml(statusText)}</text>
	</svg>`;

	return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

function composeBuildCompleteKey(buildLength: number): string {
	const S = 144;
	const cr = 12;
	const GREEN = '#2ECC71';
	const GOLD_C = '#C89B3C';

	const dotCount = Math.min(buildLength, 6);
	const dotR = 4;
	const spacing = 14;
	const totalW = (dotCount - 1) * spacing + dotR * 2;
	const startX = Math.round((S - totalW) / 2) + dotR;
	const dotY = 122;
	let dots = '';
	for (let i = 0; i < dotCount; i++) {
		dots += `<circle cx="${startX + i * spacing}" cy="${dotY}" r="${dotR}" fill="${GREEN}"/>`;
	}

	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}">
		<rect width="${S}" height="${S}" rx="${cr}" fill="#0A1428"/>
		<defs><radialGradient id="gl" cx="50%" cy="50%" r="55%">
			<stop offset="0%" stop-color="${GREEN}" stop-opacity="0.25"/>
			<stop offset="100%" stop-color="${GREEN}" stop-opacity="0"/>
		</radialGradient></defs>
		<rect x="4" y="4" width="${S - 8}" height="${S - 8}" rx="8" fill="url(#gl)"/>
		<rect x="3" y="3" width="${S - 6}" height="${S - 6}" rx="${cr - 2}" fill="none" stroke="${GREEN}" stroke-width="3"/>
		<text x="${S / 2}" y="64" font-size="48" text-anchor="middle" font-family="sans-serif" fill="${GREEN}">✓</text>
		<text x="${S / 2}" y="92" font-size="14" fill="white" text-anchor="middle" font-family="sans-serif">Build</text>
		<text x="${S / 2}" y="108" font-size="14" fill="${GOLD_C}" text-anchor="middle" font-family="sans-serif">Complete!</text>
		${dots}
	</svg>`;

	return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}


function formatGold(gold: number): string {
	if (gold >= 1000) return `${(gold / 1000).toFixed(1)}k`;
	return String(gold);
}

function truncate(str: string, maxLen: number): string {
	if (str.length <= maxLen) return str;
	return str.substring(0, maxLen - 1) + "…";
}
