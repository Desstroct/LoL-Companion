import test from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers/load.mjs";

const types = await loadTs("src/types/lol.ts", {});

// Data Dragon spell ids differ from the in-game names: Cleanse is SummonerBoost and Ghost is
// SummonerHaste. A wrong id gives a 403 on the icon, which only shows up in the plugin log.
const DDRAGON = new Set([
	"SummonerBarrier", "SummonerBoost", "SummonerDot", "SummonerExhaust", "SummonerFlash", "SummonerHaste",
	"SummonerHeal", "SummonerMana", "SummonerSmite", "SummonerSnowball", "SummonerTeleport",
]);

for (const table of ["SPELL_DISPLAY_TO_KEY", "SUMMONER_SPELL_DISPLAY_NAMES", "SUMMONER_SPELL_COOLDOWNS"]) {
	test(`${table} only uses real Data Dragon spell ids`, () => {
		const entries = Object.entries(types[table]);
		const ids = table === "SPELL_DISPLAY_TO_KEY" ? entries.map(([, v]) => v) : entries.map(([k]) => k);
		assert.deepEqual([...new Set(ids)].filter((id) => !DDRAGON.has(id)), []);
	});
}
