<div align="center">

<img src="assets/banner.svg" alt="SoundCloud Lyrics Sync" width="100%">

# SoundCloud Lyrics Sync

**Find the right lyrics. Keep them in sync. Teach the search what you mean.**

A Manifest V3 browser extension that finds lyrics for tracks playing on SoundCloud, displays them beside the player, and can synchronize timed lyrics with playback. An optional Electron overlay keeps lyrics visible above other windows.

[![Version](https://img.shields.io/badge/version-1.3.0-ff5500?style=for-the-badge)](manifest.json)
[![Manifest](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![Tests](https://img.shields.io/badge/tests-26%20passing-2ea44f?style=for-the-badge)](#tests)
[![License](https://img.shields.io/badge/license-not%20specified-lightgrey?style=for-the-badge)](#project-status)

</div>

---

## Overview

SoundCloud Lyrics Sync detects the track currently playing on SoundCloud, searches lyric sources, evaluates candidate matches, and displays the selected lyrics in an in-page panel. When timed lyrics are available, the panel follows playback automatically.

The project combines a lightweight browser extension with an optional desktop overlay powered by Electron.

## Features

- **Automatic track detection** — reads the current SoundCloud track and playback state.
- **Multiple lyric sources** — searches [Genius](https://genius.com/) and uses [LRCLIB](https://lrclib.net/) for timed lyrics and fallback results.
- **Candidate matching** — compares track titles, artists, and lyric text to reduce incorrect matches.
- **Timed lyrics** — highlights and scrolls to the current line when synchronized timestamps are available.
- **Learning from feedback** — confirming or rejecting a result updates local memory and the compact neural ranker.
- **Track memory** — remembers previously confirmed matches and rejected candidates.
- **Optional desktop overlay** — an always-on-top, configurable Electron window for lyrics outside the browser.
- **Local-first settings** — extension learning data is stored in Chrome's local extension storage.

## How it works

```text
SoundCloud player
       |
       v
Track detection (content.js)
       |
       v
Background service worker
       |
       +---- Title / artist analysis
       |
       +---- Genius candidate search
       |
       +---- LRCLIB timed-lyrics lookup
       |
       v
Candidate scoring + learned ranking
       |
       v
Lyrics panel + playback synchronization
       |
       +---- Optional Electron desktop overlay
```

The neural ranker is a compact **17 → 32 → 16 → 1** network with **1,121 trainable parameters**. It adjusts candidate ranking; it does not replace title, artist, and lyric-match checks.

## Installation — browser extension

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome or a Chromium-based browser.
3. Enable **Developer mode**.
4. Choose **Load unpacked**.
5. Select the repository folder — the folder containing `manifest.json`.
6. Open SoundCloud and use the extension popup to enable the lyrics panel.

> The extension is currently distributed as an unpacked developer build. No Chrome Web Store package is included.

## Optional desktop overlay

The `overlay/` folder contains the Electron companion app.

Requirements:
- Node.js (LTS recommended)
- npm

From the repository root:

```bash
cd overlay
npm install
npm start
```

The overlay is optional; the browser extension works without it.

## Development

Requirements:
- Node.js 18 or newer
- npm (only needed for the optional Electron overlay)

Run the test suite from the repository root:

```bash
npm test
```

Or run it directly:

```bash
node --test tests/*.test.js
```

## Tests

The v1.3.0 source archive includes **26 automated tests** covering title and artist analysis, candidate selection, LRCLIB timing behavior, feedback learning, memory, and the neural ranker.

Latest local run: **26 passed, 0 failed**.

## Project structure

```text
.
├── assets/
│   └── banner.svg
├── overlay/                 # Optional Electron desktop overlay
│   ├── main.js
│   ├── overlay.html
│   ├── overlay.js
│   └── package.json
├── scripts/                 # Helper scripts
├── tests/                   # Automated tests
├── background.js             # Extension service worker
├── content.js                # SoundCloud page integration
├── lyrics-brain.js           # Compact trainable ranker
├── lyrics-core.js            # Lyrics search and matching
├── title-resolver.js         # Track metadata analysis
├── manifest.json             # Manifest V3 configuration
├── popup.html / popup.js      # Extension popup
└── styles.css                 # In-page panel styles
```

## Updating from v1.2.0

If you already use v1.2.0 and want to preserve its learned data:

1. Back up your current extension folder.
2. Keep the existing unpacked extension entry in `chrome://extensions`.
3. Replace the files inside the **same folder** Chrome already loads with the v1.3.0 files.
4. Open `chrome://extensions` and press **Reload** for SoundCloud Lyrics Sync.
5. Reopen SoundCloud.

Do not remove the existing extension entry or load v1.3.0 from a different folder if you need to preserve the extension ID and its `chrome.storage.local` data.

**Do not press the in-app “Сброс” button** if you want to keep learned data; it intentionally clears it.

## Data and privacy

- Learning data and remembered matches are stored in the browser's `chrome.storage.local`.
- The extension contacts Genius and LRCLIB to search for lyric information.
- The optional Electron overlay communicates with the extension through a local loopback endpoint.
- This repository does not include a hosted backend or account system.

Review the source and the permissions in `manifest.json` before installing.

## Project status

**Version:** `1.3.0`  
**Status:** experimental / community testing  
**License:** not specified yet. All rights to third-party services, names, and trademarks belong to their respective owners.

Lyrics availability and matching quality depend on source coverage and metadata quality. The project cannot guarantee a correct match for every obscure, unreleased, or incorrectly tagged track.

## Acknowledgements

- [SoundCloud](https://soundcloud.com/) — music streaming platform
- [Genius](https://genius.com/) — lyric search source
- [LRCLIB](https://lrclib.net/) — timed lyric source
- [Electron](https://www.electronjs.org/) — optional desktop overlay runtime

---

<div align="center">

**SoundCloud Lyrics Sync · v1.3.0**

*Built to make finding and following lyrics feel effortless.*

</div>
