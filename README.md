# LoL Companion — Stream Deck Plugin

A comprehensive League of Legends companion plugin for Elgato Stream Deck and Stream Deck+.

**Version:** 1.8.0  
**Author:** Desstroct  
**License:** Proprietary

## Features (15 Actions)

### Lobby & Queue

| Action | Description | Stream Deck+ |
| -------- | ------------- | -------------- |
| **Game Status** | Shows LoL client state (Lobby, Queue, ChampSelect, InGame) | Key |
| **LP Tracker** | Current rank, LP, win rate, session gains | Dial: switch queue |
| **Data Status** | Tells whether the data behind the advice is current and complete; press to prepare your champions before a session, hold to download everything again | Dial: details per source |
| **Auto Accept** | Automatically accept match ready check | Key toggle |

### Champion Select

| Action | Description | Stream Deck+ |
| -------- | ------------- | -------------- |
| **Lobby Scanner** | Player info (champion, rank, win rate, mastery) | Dial: cycle players |
| **Smart Pick** | Your own champions first unless the matchup is measured as hard, plus at most one better outsider; scored on the lane matchup, your allies, the other enemies, your mastery and recent form; suggests bans for the champions you play, then for the one you declare | Dial: scroll picks |
| **Auto Rune** | Auto-import optimal runes + summoner spells from Lolalytics | Dial: WR/Popular |
| **Skill Order** | Recommended skill max order (Q > E > W) with level-by-level grid | Dial: Common/WR |
| **Comp Check** | AP/AD split of both teams, frontline check, itemization advice | Dial |

### In-Game

| Action | Description | Stream Deck+ |
| -------- | ------------- | -------------- |
| **KDA Tracker** | Live KDA, CS/min (benchmarked by role), gold | Dial: dashboard |
| **Best Item** | Next recommended item, or the best component you can afford now | Dial: browse build |
| **Lane Intel** | Lane opponent level spikes, item lead, and death windows | Dial |
| **Death Timer** | Respawn countdown + level | Dial |

### Session Tracking

| Action | Description | Stream Deck+ |
| -------- | ------------- | -------------- |
| **Session Stats** | Wins, losses, LP delta, and streaks (with tilt guard) | Dial: switch queue |
| **Coach Insights** | After a game, your gold against your lane opponent and your farm at 15 minutes; a stop sign after 3 losses in a row; your form and most played champion; strong or weak champions, losses in a row and game length only when chance is ruled out | Dial: cycle insights |

## Supported Game Modes

| Mode | Support |
| ------ | --------- |
| **Ranked Solo/Duo** | ✅ Full |
| **Ranked Flex** | ✅ Full |
| **Draft Pick** | ✅ Full |
| **Blind Pick** | ⚠️ Partial (no assigned positions) |
| **ARAM** | ⚠️ In-game stats only |
| **Arena** | ⚠️ In-game stats only (no Lolalytics data) |
| **TFT** | ❌ Not supported |

## Installation

1. Download the latest release from [Releases](../../releases)
2. Double-click the `.streamDeckPlugin` file
3. Stream Deck software will install the plugin automatically

## Requirements

- Elgato Stream Deck software v6.0+
- League of Legends client installed
- Windows 10/11 or macOS 12+

## Data Sources

- **LCU API** — League Client local API (champion select, runes, ranked stats)
- **Live Client API** — In-game data (127.0.0.1:2999)
- **Lolalytics** — Counter picks, runes, item builds
- **Data Dragon** — Champion/item icons and data

## Development

```bash
# Install dependencies
npm install

# Build
npm run build

# Watch mode (auto-rebuild + restart Stream Deck)
npm run watch
```

## Vanguard Compliance

This plugin only uses **official Riot-sanctioned APIs**:

- ✅ LCU API (League Client)
- ✅ Live Client Data API (in-game, 127.0.0.1:2999)
- ✅ Public websites/CDNs (Lolalytics, Data Dragon)

**Never touches:**

- ❌ Game process memory
- ❌ Network packets
- ❌ Game files
- ❌ Input injection

## Support

If this plugin helps you climb, consider supporting development:

[![PayPal](https://img.shields.io/badge/PayPal-Donate-blue?logo=paypal)](https://paypal.me/Desstroct)

## License

Proprietary — See [LICENSE](LICENSE) for details.
