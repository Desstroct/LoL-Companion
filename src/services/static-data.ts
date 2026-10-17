import { STATIC_DATA_PATCH } from "../data/static-data-patch";

/** How many minor patches behind the static data may be before it is flagged on screen. */
const STALE_AFTER_PATCHES = 3;

/**
 * "p16.10" when the static data (skill orders, summoner spells) is several patches behind the
 * current one, null while it is recent enough to be shown as is.
 * `currentVersion` is the Data Dragon version, e.g. "16.20.1".
 */
export function staleTag(currentVersion: string, dataPatch = STATIC_DATA_PATCH): string | null {
	const [curMajor, curMinor] = currentVersion.split(".").map(Number);
	const [dataMajor, dataMinor] = dataPatch.split(".").map(Number);
	if (![curMajor, curMinor, dataMajor, dataMinor].every(Number.isFinite)) return null;
	// A new major (season) is stale whatever the minor numbers say
	const behind = curMajor !== dataMajor ? STALE_AFTER_PATCHES : curMinor - dataMinor;
	return behind >= STALE_AFTER_PATCHES ? `p${dataPatch}` : null;
}
