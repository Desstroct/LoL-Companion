import streamDeck from "@elgato/streamdeck";

const logger = streamDeck.logger.createScope("Prefs");

/**
 * Plugin-wide preferences, persisted in Stream Deck's global settings.
 *
 * Per-action settings are unreliable here (Settings:{} in ProfilesV3), so
 * anything that must survive a plugin restart lives in global settings.
 * `setGlobalSettings` REPLACES the whole object, so every write goes through
 * read-merge-write, serialized on one queue, or two actions saving at the
 * same moment would erase each other's keys.
 */
export interface Prefs {
	/** Auto Accept toggle. Defaults to true when never set. */
	autoAcceptEnabled?: boolean;
	/** Smart Pick role override ("auto" or a lane). */
	smartPickRole?: string;
}

let queue: Promise<unknown> = Promise.resolve();

export async function getPref<K extends keyof Prefs>(key: K): Promise<Prefs[K] | undefined> {
	try {
		const all = await streamDeck.settings.getGlobalSettings<Prefs & Record<string, never>>();
		return all[key] as Prefs[K] | undefined;
	} catch (e) {
		logger.warn(`Could not read pref "${String(key)}": ${e}`);
		return undefined;
	}
}

export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]): Promise<void> {
	const run = async (): Promise<void> => {
		try {
			const all = await streamDeck.settings.getGlobalSettings<Prefs & Record<string, never>>();
			await streamDeck.settings.setGlobalSettings({ ...all, [key]: value } as Record<string, never>);
		} catch (e) {
			logger.warn(`Could not save pref "${String(key)}": ${e}`);
		}
	};
	const next = queue.then(run, run);
	queue = next;
	return next;
}
