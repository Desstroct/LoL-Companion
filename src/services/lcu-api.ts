import https from "node:https";
import streamDeck from "@elgato/streamdeck";
import { lcuConnector } from "./lcu-connector";
import type { RecentGame } from "./match-form";
import type {
	GameflowPhase,
	LcuChampSelectSession,
	LcuChampionMastery,
	LcuRankedStats,
	LcuRunePage,
	LcuSummoner,
} from "../types/lol";

const logger = streamDeck.logger.createScope("LcuApi");

/**
 * Wrapper around the LCU REST API.
 * All endpoints are relative to the LCU base URL (https://127.0.0.1:{port}).
 * Authentication is HTTP Basic with riot:{auth-token}.
 *
 * Features:
 * - Shared https.Agent for connection reuse (no socket leaks)
 * - Short-TTL request deduplication cache to avoid 7+ identical calls per poll cycle
 */
export class LcuApi {
	/** Shared agent (rejectUnauthorized: false for LCU self-signed cert) */
	private agent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });

	/** Short-lived GET cache: endpoint → { data, timestamp } */
	private getCache = new Map<string, { data: unknown; timestamp: number }>();
	private readonly GET_CACHE_TTL = 500; // 500ms dedup window
	private sweepTimer: ReturnType<typeof setInterval> | null = null;

	constructor() {
		// Periodic sweep to prevent unbounded getCache growth
		this.sweepTimer = setInterval(() => {
			const now = Date.now();
			for (const [key, val] of this.getCache) {
				if (now - val.timestamp > 5000) this.getCache.delete(key);
			}
		}, 30_000);
		if (this.sweepTimer.unref) this.sweepTimer.unref();
	}
	/**
	 * Generic GET request to the LCU API.
	 * Results are cached for 500ms to deduplicate concurrent polling calls.
	 */
	async get<T>(endpoint: string): Promise<T | null> {
		const creds = lcuConnector.getCredentials();
		if (!creds) {
			return null;
		}

		// Check dedup cache
		const cached = this.getCache.get(endpoint);
		if (cached && Date.now() - cached.timestamp < this.GET_CACHE_TTL) {
			return cached.data as T;
		} else if (cached) {
			// Evict stale entry to prevent unbounded Map growth
			this.getCache.delete(endpoint);
		}

		return new Promise((resolve) => {
			const auth = Buffer.from(`riot:${creds.password}`).toString("base64");

			const req = https.request(
				{
					hostname: "127.0.0.1",
					port: creds.port,
					path: endpoint,
					method: "GET",
					headers: {
						Authorization: `Basic ${auth}`,
						Accept: "application/json",
					},
					agent: this.agent,
				},
				(res) => {
					let data = "";
					res.on("data", (chunk: Buffer) => { data += chunk.toString(); });
					res.on("end", () => {
						try {
							if (res.statusCode === 200) {
								const parsed = JSON.parse(data) as T;
								this.getCache.set(endpoint, { data: parsed, timestamp: Date.now() });
								resolve(parsed);
							} else {
								logger.warn(`LCU ${endpoint} returned ${res.statusCode}`);
								resolve(null);
							}
						} catch (e) {
							logger.error(`LCU parse error on ${endpoint}: ${e}`);
							resolve(null);
						}
					});
				},
			);

			req.on("error", (e) => {
				logger.debug(`LCU request error on ${endpoint}: ${e.message}`);
				resolve(null);
			});

			req.setTimeout(3000, () => {
				req.destroy();
				resolve(null);
			});

			req.end();
		});
	}

	/**
	 * Generic POST request to the LCU API.
	 */
	async post(endpoint: string, body?: unknown): Promise<boolean> {
		const creds = lcuConnector.getCredentials();
		if (!creds) {
			return false;
		}

		return new Promise((resolve) => {
			const auth = Buffer.from(`riot:${creds.password}`).toString("base64");
			const postData = body ? JSON.stringify(body) : "";

			const req = https.request(
				{
					hostname: "127.0.0.1",
					port: creds.port,
					path: endpoint,
					method: "POST",
					headers: {
						Authorization: `Basic ${auth}`,
						"Content-Type": "application/json",
						"Content-Length": Buffer.byteLength(postData),
					},
					agent: this.agent,
				},
				(res) => {
					let data = "";
					res.on("data", (chunk: Buffer) => { data += chunk.toString(); });
					res.on("end", () => {
						if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
							resolve(true);
						} else {
							logger.warn(`LCU POST ${endpoint} returned ${res.statusCode}`);
							resolve(false);
						}
					});
				},
			);

			req.on("error", (e) => {
				logger.debug(`LCU POST error on ${endpoint}: ${e.message}`);
				resolve(false);
			});

			req.setTimeout(3000, () => {
				req.destroy();
				resolve(false);
			});

			req.write(postData);
			req.end();
		});
	}

	// ---- Gameflow ----

	/**
	 * Get the current gameflow phase.
	 */
	async getGameflowPhase(): Promise<GameflowPhase> {
		const phase = await this.get<string>("/lol-gameflow/v1/gameflow-phase");
		return (phase as GameflowPhase) ?? "None";
	}

	// ---- Champion Select ----

	/**
	 * Get the current champion select session.
	 */
	async getChampSelectSession(): Promise<LcuChampSelectSession | null> {
		return this.get<LcuChampSelectSession>("/lol-champ-select/v1/session");
	}

	// ---- Summoner ----

	/**
	 * Get the current logged-in summoner.
	 */
	async getCurrentSummoner(): Promise<LcuSummoner | null> {
		return this.get<LcuSummoner>("/lol-summoner/v1/current-summoner");
	}

	/**
	 * Get the player's region/locale info from the Riot Client.
	 * Returns the region string (e.g., "EUW", "NA", "KR").
	 */
	async getRegion(): Promise<string | null> {
		const data = await this.get<{ region: string; locale: string }>("/riotclient/region-locale");
		return data?.region ?? null;
	}

	/**
	 * Get a summoner by PUUID.
	 */
	async getSummonerByPuuid(puuid: string): Promise<LcuSummoner | null> {
		return this.get<LcuSummoner>(`/lol-summoner/v2/summoners/puuid/${encodeURIComponent(puuid)}`);
	}

	// ---- Ranked ----

	/**
	 * Get ranked stats for a summoner by PUUID.
	 */
	async getRankedStats(puuid: string): Promise<LcuRankedStats | null> {
		return this.get<LcuRankedStats>(`/lol-ranked/v1/ranked-stats/${encodeURIComponent(puuid)}`);
	}

	/**
	 * Get ranked stats for the current summoner.
	 */
	async getCurrentRankedStats(): Promise<LcuRankedStats | null> {
		return this.get<LcuRankedStats>("/lol-ranked/v1/current-ranked-stats");
	}

	// ---- Champion Mastery ----

	/** Cache: puuid ("" = local player) -> mastery list. */
	private masteryCache = new Map<string, { data: LcuChampionMastery[]; timestamp: number }>();
	private static readonly MASTERY_TTL = 60_000;

	/**
	 * Full champion mastery list for a player, highest points first.
	 *
	 * Riot removed `/lol-collections/v1/inventories/{summonerId}/champion-mastery*`
	 * (404 since 2026-09) — mastery is keyed by puuid now. Omit `puuid` for the
	 * local player. Cached for a minute since it can't change mid champ select.
	 */
	async getChampionMastery(puuid?: string): Promise<LcuChampionMastery[]> {
		const key = puuid ?? "";
		const hit = this.masteryCache.get(key);
		if (hit && Date.now() - hit.timestamp < LcuApi.MASTERY_TTL) return hit.data;

		const path = puuid
			? `/lol-champion-mastery/v1/${puuid}/champion-mastery`
			: "/lol-champion-mastery/v1/local-player/champion-mastery";
		const data = (await this.get<LcuChampionMastery[]>(path)) ?? [];
		this.masteryCache.set(key, { data, timestamp: Date.now() });
		return data;
	}

	/**
	 * Get top N champions by mastery points for a player.
	 */
	async getTopChampionMastery(puuid: string | undefined, count = 3): Promise<LcuChampionMastery[]> {
		const all = await this.getChampionMastery(puuid);
		return [...all].sort((a, b) => b.championPoints - a.championPoints).slice(0, count);
	}

	/**
	 * Get mastery data for a specific champion for a player.
	 */
	async getChampionMasteryById(puuid: string | undefined, championId: number): Promise<LcuChampionMastery | null> {
		if (championId <= 0) return null;
		const all = await this.getChampionMastery(puuid);
		return all.find((m) => m.championId === championId) ?? null;
	}

	// ---- Match history of any player ----

	/** Cache: puuid -> recent games. History cannot change during a champ select. */
	private historyCache = new Map<string, { data: RecentGame[]; timestamp: number }>();
	private static readonly HISTORY_TTL = 3 * 60_000;

	/**
	 * Recent games of any player (the lobby's other players included), newest
	 * first. Cached for minutes because Lobby Scanner polls every 2s; an empty
	 * result is cached too so a missing history is not re-requested each tick.
	 */
	async getRecentGames(puuid: string, count = 20): Promise<RecentGame[]> {
		if (!puuid) return [];
		const hit = this.historyCache.get(puuid);
		if (hit && Date.now() - hit.timestamp < LcuApi.HISTORY_TTL) return hit.data;

		const raw = await this.get<{
			games?: { games?: Array<{
				gameCreation: number;
				queueId: number;
				participants?: Array<{ championId: number; stats?: { win?: boolean } }>;
			}> };
		}>(`/lol-match-history/v1/products/lol/${puuid}/matches?begIndex=0&endIndex=${count}`);

		const data: RecentGame[] = (raw?.games?.games ?? []).map((g) => ({
			gameCreation: g.gameCreation,
			queueId: g.queueId,
			championId: g.participants?.[0]?.championId ?? 0,
			win: g.participants?.[0]?.stats?.win === true,
		}));
		this.historyCache.set(puuid, { data, timestamp: Date.now() });
		return data;
	}

	// ---- HTTP helpers for PUT / DELETE ----

	/**
	 * Generic PUT request to the LCU API.
	 */
	async put<T = unknown>(endpoint: string, body?: unknown): Promise<T | null> {
		return (await this.request<T>("PUT", endpoint, body)) ?? null;
	}

	/**
	 * Generic PATCH request to the LCU API.
	 * Returns the parsed response on success, or undefined if body is empty.
	 * Returns null on error.
	 */
	async patch<T = unknown>(endpoint: string, body?: unknown): Promise<T | undefined | null> {
		logger.debug(`PATCH ${endpoint} body: ${JSON.stringify(body)}`);
		const result = await this.request<T>("PATCH", endpoint, body);
		return result;
	}

	/**
	 * Generic DELETE request to the LCU API.
	 */
	async del(endpoint: string): Promise<boolean> {
		const creds = lcuConnector.getCredentials();
		if (!creds) return false;

		return new Promise((resolve) => {
			const auth = Buffer.from(`riot:${creds.password}`).toString("base64");

			const req = https.request(
				{
					hostname: "127.0.0.1",
					port: creds.port,
					path: endpoint,
					method: "DELETE",
					headers: { Authorization: `Basic ${auth}` },
					agent: this.agent,
				},
				(res) => {
					let data = "";
					res.on("data", (chunk: Buffer) => { data += chunk.toString(); });
					res.on("end", () => {
						resolve(res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300);
					});
				},
			);

			req.on("error", () => resolve(false));
			req.setTimeout(3000, () => { req.destroy(); resolve(false); });
			req.end();
		});
	}

	/**
	 * Generic request returning parsed JSON (used by PUT).
	 */
	private async request<T>(method: string, endpoint: string, body?: unknown): Promise<T | null | undefined> {
		const creds = lcuConnector.getCredentials();
		if (!creds) return null;

		return new Promise((resolve) => {
			const auth = Buffer.from(`riot:${creds.password}`).toString("base64");
			const postData = body ? JSON.stringify(body) : "";

			const req = https.request(
				{
					hostname: "127.0.0.1",
					port: creds.port,
					path: endpoint,
					method,
					headers: {
						Authorization: `Basic ${auth}`,
						"Content-Type": "application/json",
						"Content-Length": Buffer.byteLength(postData),
						Accept: "application/json",
					},
					agent: this.agent,
				},
				(res) => {
					let data = "";
					res.on("data", (chunk: Buffer) => { data += chunk.toString(); });
					res.on("end", () => {
						try {
							if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300 && data.length > 0) {
								resolve(JSON.parse(data) as T);
							} else if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
								// Success but no body (e.g. PATCH 204) — resolve undefined
								// so callers can distinguish from null (error)
								resolve(undefined);
							} else {
								logger.warn(`LCU ${method} ${endpoint} returned ${res.statusCode}: ${data.slice(0, 200)}`);
								resolve(null);
							}
						} catch {
							resolve(null);
						}
					});
				},
			);

			req.on("error", (e) => {
				logger.warn(`LCU ${method} ${endpoint} error: ${e.message}`);
				resolve(null);
			});
			req.setTimeout(3000, () => { req.destroy(); resolve(null); });
			req.write(postData);
			req.end();
		});
	}

	// ---- Perks / Rune Pages ----

	/**
	 * Get all custom rune pages.
	 */
	async getRunePages(): Promise<LcuRunePage[]> {
		return (await this.get<LcuRunePage[]>("/lol-perks/v1/pages")) ?? [];
	}

	/**
	 * Get the current active rune page.
	 */
	async getCurrentRunePage(): Promise<LcuRunePage | null> {
		return this.get<LcuRunePage>("/lol-perks/v1/currentpage");
	}

	/**
	 * Create a new rune page. Returns the created page.
	 */
	async createRunePage(page: Omit<LcuRunePage, "id" | "isActive" | "isDeletable" | "isEditable" | "isValid" | "lastModified" | "order">): Promise<LcuRunePage | null> {
		const creds = lcuConnector.getCredentials();
		if (!creds) return null;
		return (await this.request<LcuRunePage>("POST", "/lol-perks/v1/pages", page)) ?? null;
	}

	/**
	 * Update an existing rune page by ID.
	 */
	async updateRunePage(id: number, page: Partial<LcuRunePage>): Promise<LcuRunePage | null> {
		return this.put<LcuRunePage>(`/lol-perks/v1/pages/${id}`, page);
	}

	/**
	 * Delete a rune page by ID.
	 */
	async deleteRunePage(id: number): Promise<boolean> {
		return this.del(`/lol-perks/v1/pages/${id}`);
	}

	// ---- Summoner Spells ----

	/**
	 * Update the current player's summoner spells during champion select.
	 * Uses PATCH /lol-champ-select/v1/session/my-selection.
	 *
	 * @param spell1Id First summoner spell ID (e.g. 4 = Flash)
	 * @param spell2Id Second summoner spell ID (e.g. 14 = Ignite)
	 */
	async setSummonerSpells(spell1Id: number, spell2Id: number): Promise<boolean> {
		const result = await this.patch("/lol-champ-select/v1/session/my-selection", {
			spell1Id,
			spell2Id,
		});
		return result !== null;
	}
}

// Singleton instance
export const lcuApi = new LcuApi();
