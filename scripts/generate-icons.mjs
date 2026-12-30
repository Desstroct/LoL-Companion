/**
 * generate-icons.mjs
 * Downloads REAL LoL assets from Data Dragon / Community Dragon and generates
 * all required Stream Deck plugin icons.
 *
 * Usage: node scripts/generate-icons.mjs
 *
 * Icon requirements (Stream Deck SDK v2):
 *   Action icon   (sidebar)  : 20×20  /  @2x 40×40
 *   Key image     (on key)   : 72×72  /  @2x 144×144  — full color
 *   Category icon (sidebar)  : 28×28  /  @2x 56×56
 *   Marketplace   (store)    : 144×144 / @2x 288×288  — full color
 */

import sharp from 'sharp';
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'com.desstroct.lol-api.sdPlugin');
const IMGS = path.join(PLUGIN_DIR, 'imgs');

// LoL color palette
const GOLD = '#C89B3C';
const DARK_BLUE = '#0A1428';

// ─────────────────────────── Helpers ───────────────────────────

function download(url) {
  return new Promise((resolve, reject) => {
    const get = url.startsWith('https') ? https.get : http.get;
    get(url, { rejectUnauthorized: false }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return download(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', reject);
  });
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Fetch the latest Data Dragon version.
 */
async function getLatestDDVersion() {
  const data = await download('https://ddragon.leagueoflegends.com/api/versions.json');
  const versions = JSON.parse(data.toString());
  return versions[0]; // Latest patch
}

// ─────────────────── Key Image Compositing ───────────────────

/**
 * Create a key image from a source image buffer.
 * Composites the LoL asset onto a dark blue background with gold border.
 */
/** Dark blue key background with the gold border shared by every key image. */
function keyFrameSvg(size2x) {
  const borderWidth = 3;
  const cornerRadius = 14;
  return `<svg width="${size2x}" height="${size2x}">
    <rect x="0" y="0" width="${size2x}" height="${size2x}" rx="${cornerRadius}" ry="${cornerRadius}" fill="${DARK_BLUE}"/>
    <rect x="${borderWidth}" y="${borderWidth}" width="${size2x - borderWidth * 2}" height="${size2x - borderWidth * 2}"
      rx="${cornerRadius - borderWidth}" ry="${cornerRadius - borderWidth}" stroke="${GOLD}" stroke-width="${borderWidth}" fill="none"/>
  </svg>`;
}

async function createKeyImage(sourceBuffer, outDir, baseName = 'key', size1x = 72) {
  ensureDir(outDir);
  const size2x = size1x * 2;
  const innerPadding = Math.round(size2x * 0.1);

  // Create dark background with gold border
  const bgSvg = keyFrameSvg(size2x);

  const bg = await sharp(Buffer.from(bgSvg)).png().toBuffer();

  // Subtle gold inner glow (radial gradient behind the icon)
  const glowR = Math.round(size2x * 0.38);
  const cx = Math.round(size2x / 2);
  const cy = Math.round(size2x / 2);
  const glowSvg = `<svg width="${size2x}" height="${size2x}" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <radialGradient id="g" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="${GOLD}" stop-opacity="0.22"/>
        <stop offset="55%" stop-color="${GOLD}" stop-opacity="0.07"/>
        <stop offset="100%" stop-color="${GOLD}" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <circle cx="${cx}" cy="${cy}" r="${glowR}" fill="url(#g)"/>
  </svg>`;
  const glowLayer = await sharp(Buffer.from(glowSvg)).resize(size2x, size2x).png().toBuffer();

  // Resize source icon to fit inside the border
  const iconSize = size2x - innerPadding * 2;
  const resizedIcon = await sharp(sourceBuffer)
    .resize(iconSize, iconSize, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

  // Composite: background → glow → icon
  const buf2x = await sharp(bg)
    .composite([
      { input: glowLayer, left: 0, top: 0 },
      { input: resizedIcon, left: innerPadding, top: innerPadding },
    ])
    .png()
    .toBuffer();

  const buf1x = await sharp(buf2x).resize(size1x, size1x).png().toBuffer();

  fs.writeFileSync(path.join(outDir, `${baseName}.png`), buf1x);
  fs.writeFileSync(path.join(outDir, `${baseName}@2x.png`), buf2x);
  console.log(`  ✓ ${baseName}.png (${size1x}×${size1x}) + @2x (${size2x}×${size2x})`);
}

/**
 * Create a sidebar icon from a source image buffer.
 * Resizes to 20×20 (1x) and 40×40 (2x).
 */
async function createSidebarIcon(sourceBuffer, outDir, baseName = 'icon', size1x = 20) {
  ensureDir(outDir);
  const size2x = size1x * 2;

  const buf2x = await sharp(sourceBuffer)
    .resize(size2x, size2x, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

  const buf1x = await sharp(buf2x).resize(size1x, size1x).png().toBuffer();

  fs.writeFileSync(path.join(outDir, `${baseName}.png`), buf1x);
  fs.writeFileSync(path.join(outDir, `${baseName}@2x.png`), buf2x);
  console.log(`  ✓ ${baseName}.png (${size1x}×${size1x}) + @2x (${size2x}×${size2x})`);
}

// ─────────────────── LoL Asset Definitions ───────────────────

/**
 * Each action mapped to a Data Dragon / Community Dragon asset URL.
 */
function getAssetUrls(ddVersion) {
  const DD = `https://ddragon.leagueoflegends.com/cdn/${ddVersion}`;
  const CD = 'https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1';

  return {
    // Game Status → Poro profile icon (LoL mascot)
    'game-status': `${DD}/img/profileicon/29.png`,

    // Lobby Scanner → Oracle Lens (scanning/vision)
    'lobby-scanner': `${DD}/img/item/3364.png`,

    // Summoner Tracker → Flash (most tracked spell)
    'summoner-tracker': `${DD}/img/spell/SummonerFlash.png`,

    // Jungle Timer → Smite (quintessential jungle spell)
    'jungle-timer': `${DD}/img/spell/SummonerSmite.png`,

    // KDA Tracker → Mejai's Soulstealer (stacks on kills/assists!)
    'kda-tracker': `${DD}/img/item/3041.png`,

    // Auto Accept → Stopwatch (timing — accepting at the right moment)
    'auto-accept': `${DD}/img/item/2420.png`,

    // Counterpick → Thornmail (THE counter item in LoL)
    'counterpick': `${DD}/img/item/3075.png`,

    // Best Pick → B.F. Sword (raw power — the best champion choice)
    'best-pick': `${DD}/img/item/1038.png`,

    // Lobby Level → Doran's Ring (classic starting item)
    'lobby-level': `${DD}/img/item/1056.png`,

    // Auto Rune → Conqueror keystone (most iconic rune) from Community Dragon
    'auto-rune': `${CD}/perk-images/styles/precision/conqueror/conqueror.png`,

    // Death Timer → Dead Man's Plate (skull on a plate — perfect for death/respawn)
    'death-timer': `${DD}/img/item/3742.png`,

    // Auto Pick/Ban → Blade of the Ruined King (iconic weapon — champion power/selection)
    'auto-pick': `${DD}/img/item/3153.png`,

    // Best Item → Rabadon's Deathcap (THE best item — wizard hat)
    'best-item': `${DD}/img/item/3089.png`,

    // LP Tracker → Dark Seal (tracks glory stacks — LP progress metaphor)
    'lp-tracker': `${DD}/img/item/1082.png`,

    // Profile Switch → Teleport (switching/teleporting between profiles)
    'profile-switch': `${DD}/img/spell/SummonerTeleport.png`,

    // Enemy Builds → Guardian Angel (seeing enemy defensive itemization)
    'enemy-builds': `${DD}/img/item/3026.png`,

    // Jungle Path → Stalker's Blade / Jungle item (pathing through the jungle)
    'jungle-path': `${DD}/img/item/3113.png`,

    // Skill Order → Amplifying Tome (spellbook — leveling your abilities)
    'skill-order': `${DD}/img/item/1052.png`,

    // Lane Intel → Control Ward (watching your lane opponent)
    'lane-intel': `${DD}/img/item/2055.png`,

    // Comp Check → Locket of the Iron Solari (team-wide utility)
    'comp-check': `${DD}/img/item/3190.png`,

    // Coach Insights → Rod of Ages (growth over time)
    'coach-insights': `${DD}/img/item/6657.png`,
    'data-status': null, // drawn from SIDEBAR_GLYPHS

    // Team Comp → Banner of Command (team coordination symbol)
    'team-comp': `${DD}/img/spell/SummonerBarrier.png`,

    // Power Spike → Infinity Edge (power spike item — amplifies damage)
    'power-spike': `${DD}/img/item/3031.png`,

    // Dodge Advisor → Zhonya's Hourglass (dodge/stasis metaphor)
    'dodge-advisor': `${DD}/img/item/3157.png`,

    // Recall Window → Warding Totem (game awareness — knowing when to back)
    'recall-window': `${DD}/img/item/3340.png`,
  };
}

// ─────────────────── Action list icons (Elgato spec) ───────────────────

/**
 * Elgato requires an action's list icon (manifest "Icon") to be monochrome
 * #FFFFFF on a transparent background, 20x20 and 40x40 (@2x). A resized
 * photographic asset can never meet that, so list icons are bold white glyphs
 * drawn on a 40x40 grid. Actions without an entry here keep their current
 * icon.png untouched.
 */
const SIDEBAR_GLYPHS = {
  // Lane Intel → an eye: watching your lane opponent
  'lane-intel': '<path d="M3 20 Q20 5 37 20 Q20 35 3 20 Z"/><circle cx="20" cy="20" r="5.5" fill="#FFFFFF"/>',
  // Comp Check → two overlapping circles: the two damage profiles of a team
  'comp-check': '<circle cx="14.5" cy="20" r="10.5"/><circle cx="25.5" cy="20" r="10.5"/>',
  // Data Status → a refresh arrow around a check mark
  'data-status': '<path d="M34 20 A14 14 0 1 1 28.5 8.9"/><path d="M29.5 2.5 V10 H22"/><path d="M14 20.5 L18.5 25 L26 16"/>',
  // Coach Insights → rising bars: your trend over time
  'coach-insights': '<path d="M6 35.5 H34"/><g fill="#FFFFFF" stroke="none"><rect x="7" y="22" width="6" height="11"/><rect x="17" y="14" width="6" height="19"/><rect x="27" y="5" width="6" height="28"/></g>',
};

function glyphSvg(glyph) {
  return Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" fill="none" stroke="#FFFFFF" ' +
    'stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round">' + glyph + '</svg>',
  );
}

/**
 * Default key image (State image, 72×72 / 144×144): the same dark-blue, gold-framed
 * tile as the other simple keys, with the white glyph centred. This is what the key
 * shows whenever the action has nothing live to display (e.g. out of game).
 */
async function createGlyphKeyImage(glyph, outDir, baseName = 'key', size1x = 72) {
  ensureDir(outDir);
  const size2x = size1x * 2;
  const glyphSize = Math.round(size2x * 0.56);
  const bg = await sharp(Buffer.from(keyFrameSvg(size2x))).png().toBuffer();
  const g = await sharp(glyphSvg(glyph), { density: 72 * (glyphSize * 4 / 40) })
    .resize(glyphSize, glyphSize)
    .png()
    .toBuffer();
  const offset = Math.round((size2x - glyphSize) / 2);
  const buf2x = await sharp(bg).composite([{ input: g, left: offset, top: offset }]).png().toBuffer();
  const buf1x = await sharp(buf2x).resize(size1x, size1x).png().toBuffer();

  fs.writeFileSync(path.join(outDir, `${baseName}.png`), buf1x);
  fs.writeFileSync(path.join(outDir, `${baseName}@2x.png`), buf2x);
  console.log(`  ✓ ${baseName}.png (${size1x}×${size1x}) + @2x (${size2x}×${size2x}) — white glyph on the shared key frame`);
}

async function createGlyphIcon(glyph, outDir, baseName = 'icon', size1x = 20) {
  ensureDir(outDir);
  const size2x = size1x * 2;
  const svg = glyphSvg(glyph);
  const render = (size) => sharp(svg, { density: 72 * (size * 8 / 40) })
    .resize(size, size)
    .png()
    .toBuffer();

  fs.writeFileSync(path.join(outDir, `${baseName}.png`), await render(size1x));
  fs.writeFileSync(path.join(outDir, `${baseName}@2x.png`), await render(size2x));
  console.log(`  ✓ ${baseName}.png (${size1x}×${size1x}) + @2x (${size2x}×${size2x}) — white glyph on transparent`);
}

// ─────────────────── Keystone Rune Icons ───────────────────

/**
 * All 14 keystone rune icons from Community Dragon.
 * These are downloaded and saved individually so the plugin can dynamically
 * swap the key image based on the detected keystone.
 */
function getKeystoneUrls() {
  const CD = 'https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1';
  return {
    // Precision
    8005: `${CD}/perk-images/styles/precision/presstheattack/presstheattack.png`,
    8008: `${CD}/perk-images/styles/precision/lethaltempo/lethaltempotemp.png`,
    8010: `${CD}/perk-images/styles/precision/conqueror/conqueror.png`,
    8021: `${CD}/perk-images/styles/precision/fleetfootwork/fleetfootwork.png`,
    // Domination
    8112: `${CD}/perk-images/styles/domination/electrocute/electrocute.png`,
    8124: `${CD}/perk-images/styles/domination/predator/predator.png`,
    8128: `${CD}/perk-images/styles/domination/darkharvest/darkharvest.png`,
    9923: `${CD}/perk-images/styles/domination/hailofblades/hailofblades.png`,
    // Sorcery
    8214: `${CD}/perk-images/styles/sorcery/summonaery/summonaery.png`,
    8229: `${CD}/perk-images/styles/sorcery/arcanecomet/arcanecomet.png`,
    8230: `${CD}/perk-images/styles/sorcery/phaserush/phaserush.png`,
    // Resolve
    8437: `${CD}/perk-images/styles/resolve/graspoftheundying/graspoftheundying.png`,
    8439: `${CD}/perk-images/styles/resolve/veteranaftershock/veteranaftershock.png`,
    8465: `${CD}/perk-images/styles/resolve/guardian/guardian.png`,
    // Inspiration
    8351: `${CD}/perk-images/styles/inspiration/glacialaugment/glacialaugment.png`,
    8360: `${CD}/perk-images/styles/inspiration/unsealedspellbook/unsealedspellbook.png`,
    8369: `${CD}/perk-images/styles/inspiration/firststrike/firststrike.png`,
  };
}

// ─────────────────── Rune Tree Style Icons ───────────────────

/**
 * Tree style icons (the small circular emblems for each rune tree).
 * Used to show the secondary tree on the key image alongside the keystone.
 */
function getTreeStyleUrls() {
  const CD = 'https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1';
  return {
    8000: `${CD}/perk-images/styles/7201_precision.png`,
    8100: `${CD}/perk-images/styles/7200_domination.png`,
    8200: `${CD}/perk-images/styles/7202_sorcery.png`,
    8400: `${CD}/perk-images/styles/7204_resolve.png`,
    8300: `${CD}/perk-images/styles/7203_whimsy.png`,
  };
}

// ─────────────────── Marketplace / Category SVGs ───────────────────

const CATEGORY_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 56 56">
  <polygon points="28,4 50,16 50,40 28,52 6,40 6,16" fill="${DARK_BLUE}" stroke="${GOLD}" stroke-width="2"/>
  <polygon points="28,14 40,20 40,36 28,42 16,36 16,20" fill="none" stroke="${GOLD}" stroke-width="1.5" opacity="0.6"/>
  <circle cx="28" cy="28" r="5" fill="${GOLD}"/>
</svg>`;

const MARKETPLACE_SVG = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 288 288">
  <rect width="288" height="288" rx="32" ry="32" fill="${DARK_BLUE}"/>
  <rect x="6" y="6" width="276" height="276" rx="28" ry="28" stroke="${GOLD}" stroke-width="4" fill="none"/>
  <path d="M144 50 L210 80 L210 160 Q210 220 144 250 Q78 220 78 160 L78 80 Z"
    stroke="${GOLD}" stroke-width="5" fill="none"/>
  <path d="M144 60 L202 87 L202 158 Q202 212 144 240 Q86 212 86 158 L86 87 Z"
    fill="${DARK_BLUE}" opacity="0.8"/>
  <path d="M144 90 L180 150 L144 210 L108 150 Z"
    stroke="${GOLD}" stroke-width="3" fill="${GOLD}" opacity="0.15"/>
  <path d="M144 90 L180 150 L144 210 L108 150 Z"
    stroke="${GOLD}" stroke-width="3" fill="none"/>
  <ellipse cx="144" cy="148" rx="22" ry="13" stroke="${GOLD}" stroke-width="2.5" fill="none"/>
  <circle cx="144" cy="148" r="6" fill="${GOLD}"/>
  <circle cx="144" cy="50" r="8" fill="${DARK_BLUE}" stroke="${GOLD}" stroke-width="2.5"/>
  <circle cx="144" cy="50" r="3" fill="${GOLD}"/>
</svg>`;

// ─────────────────────────── Main ───────────────────────────

async function main() {
  console.log('🎮 Generating LoL Companion icons from REAL League assets…\n');

  // 1. Resolve latest Data Dragon version
  console.log('── Resolving Data Dragon version ──');
  let ddVersion;
  try {
    ddVersion = await getLatestDDVersion();
    console.log(`  ✓ Using Data Dragon v${ddVersion}\n`);
  } catch (e) {
    ddVersion = '14.24.1'; // Fallback
    console.log(`  ⚠ Could not fetch version, falling back to v${ddVersion}\n`);
  }

  const assets = getAssetUrls(ddVersion);

  // 2. Download and generate action icons
  console.log('── Downloading LoL assets & generating action icons ──');
  // Optional CLI filter: `node scripts/generate-icons.mjs lane-intel comp-check`
  // regenerates only those actions and skips every other section, so adding an
  // icon does not rewrite the whole set (the catalogue still lists removed actions).
  const only = process.argv.slice(2);
  const todo = only.length > 0
    ? Object.entries(assets).filter(([name]) => only.includes(name))
    : Object.entries(assets);
  if (only.length > 0) {
    const unknown = only.filter((n) => !(n in assets));
    if (unknown.length > 0) {
      console.log(`  ✗ Unknown action(s): ${unknown.join(', ')}`);
      process.exit(1);
    }
  }

  for (const [actionName, url] of todo) {
    const outDir = path.join(IMGS, 'actions', actionName);
    console.log(`\n${actionName}:`);

    // Glyph actions use the same simple white-on-dark look as the other keys,
    // both for the key image and the list icon: nothing to download.
    if (SIDEBAR_GLYPHS[actionName]) {
      await createGlyphKeyImage(SIDEBAR_GLYPHS[actionName], outDir, 'key', 72);
      await createGlyphIcon(SIDEBAR_GLYPHS[actionName], outDir, 'icon', 20);
      continue;
    }

    console.log(`  ↓ ${url}`);

    try {
      const buf = await download(url);
      console.log(`  ✓ Downloaded (${buf.length} bytes)`);

      // Key image (72×72 / 144×144) — composited on LoL-themed background
      await createKeyImage(buf, outDir, 'key', 72);

      // Sidebar icon (20×20 / 40×40) — just the asset resized
      if (SIDEBAR_GLYPHS[actionName]) {
        await createGlyphIcon(SIDEBAR_GLYPHS[actionName], outDir, 'icon', 20);
      } else {
        console.log('  - icon.png kept: no glyph defined (a resized game asset would break the white-on-transparent rule)');
      }
    } catch (err) {
      console.log(`  ✗ Failed: ${err.message}`);
      console.log(`  → Keeping existing icons for ${actionName}`);
    }
  }

  if (only.length > 0) {
    console.log('\nDone (filtered run — keystones, trees and marketplace assets left untouched).');
    return;
  }

  // 3. Keystone rune icons for Auto Rune (individual icons per keystone)
  console.log('\n── Keystone Rune Icons ──');
  const keystones = getKeystoneUrls();
  const keystoneDir = path.join(IMGS, 'actions', 'auto-rune', 'keystones');
  for (const [id, url] of Object.entries(keystones)) {
    console.log(`  Keystone ${id}:`);
    console.log(`    ↓ ${url}`);
    try {
      const buf = await download(url);
      console.log(`    ✓ Downloaded (${buf.length} bytes)`);
      await createKeyImage(buf, keystoneDir, String(id), 72);
    } catch (err) {
      console.log(`    ✗ Failed: ${err.message}`);
    }
  }

  // 3b. Rune tree style icons (small emblems for secondary tree display)
  console.log('\n── Rune Tree Style Icons ──');
  const treeStyles = getTreeStyleUrls();
  const treeDir = path.join(IMGS, 'actions', 'auto-rune', 'trees');
  for (const [id, url] of Object.entries(treeStyles)) {
    console.log(`  Tree ${id}:`);
    console.log(`    ↓ ${url}`);
    try {
      const buf = await download(url);
      console.log(`    ✓ Downloaded (${buf.length} bytes)`);
      // Save as simple resized PNGs (48×48 for @2x badge, 24×24 for @1x)
      await createSidebarIcon(buf, treeDir, String(id), 24);
    } catch (err) {
      console.log(`    ✗ Failed: ${err.message}`);
    }
  }

  // 4. Category icon (SVG → 28×28 / 56×56)
  console.log('\n── Category Icon ──');
  const catDir = path.join(IMGS, 'plugin');
  ensureDir(catDir);
  const cat2x = await sharp(Buffer.from(CATEGORY_SVG)).resize(56, 56).png().toBuffer();
  const cat1x = await sharp(cat2x).resize(28, 28).png().toBuffer();
  fs.writeFileSync(path.join(catDir, 'category-icon.png'), cat1x);
  fs.writeFileSync(path.join(catDir, 'category-icon@2x.png'), cat2x);
  console.log('  ✓ category-icon.png (28×28) + @2x (56×56)');

  // 5. Marketplace icon (SVG → 144×144 / 288×288)
  console.log('\n── Marketplace Icon ──');
  const mp2x = await sharp(Buffer.from(MARKETPLACE_SVG)).resize(288, 288).png().toBuffer();
  const mp1x = await sharp(mp2x).resize(144, 144).png().toBuffer();
  fs.writeFileSync(path.join(catDir, 'marketplace.png'), mp1x);
  fs.writeFileSync(path.join(catDir, 'marketplace@2x.png'), mp2x);
  console.log('  ✓ marketplace.png (144×144) + @2x (288×288)');

  console.log('\n✅ All icons generated from real LoL assets!');
  console.log(`   Output: ${IMGS}`);
}

main().catch((err) => {
  console.error('❌ Error:', err);
  process.exit(1);
});
