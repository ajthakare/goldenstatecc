# GSCC Instagram Highlights Reel Generator

Automated local utility for **Golden State Cricket Club (`@goldenstate_cc`)** that turns 2–3.5 hour NCCA YouTube match livestreams and NCCA scorecards into pro-broadcast **under-3-minute (`≤ 178s`, or `≤ 240s` on rare GSCC derbies) `1080×1920` (9:16) Instagram Reels**, ready-to-post **`4:5` Instagram Cover JPEGs**, and **auto-generated Instagram captions**—without burning through AI video-scanning quota.

Supports all four GSCC squads (**GSCC Tigers**, **GSCC Bulls**, **GSCC ThunderCats**, **GSCC Bears**) with bundled high-res squad crests, `Inter Variable` typography, and automatic balanced both-teams mode on intra-club GSCC-vs-GSCC derbies.

> **Companion Google Doc (Optional):** Club members with Drive access can also view the visual multi-tab [GSCC Cricket Highlights Reel Generator — Guide & Architecture](https://docs.google.com/document/d/1qfEopm6rYRhbVKiAc37qBUejRhAjZJDEHgAD2RIL8no/edit?tab=t.0) (includes `v2` rendered Reel previews). Everything required to set up, run, troubleshoot, and contribute is documented directly in this README.

---

## Table of Contents

- [Key Capabilities (`v6.1` Broadcast Suite)](#key-capabilities-v61-broadcast-suite)
- [System Architecture](#system-architecture)
- [Prerequisites & One-Time Setup (macOS)](#prerequisites--one-time-setup-macos)
- [How to Run: AI Chat vs. Terminal CLI](#how-to-run-ai-chat-vs-terminal-cli)
- [No-Video Matchday Recap Reel (`gscc-highlights recap`)](#no-video-matchday-recap-reel-gscc-highlights-recap)
- [NCCA Scorecard Sources (Browser Automation + Fallback)](#ncca-scorecard-sources-browser-automation--fallback)
- [CLI Reference](#cli-reference)
- [Configuration & Customization (`config/club.yaml`)](#configuration--customization-configclubyaml)
- [Workspace, Caching & Disk Management](#workspace-caching--disk-management)
- [AI Quota Breakdown & Verified Benchmarks](#ai-quota-breakdown--verified-benchmarks)
- [Troubleshooting & FAQ](#troubleshooting--faq)
- [Directory Layout, Module Map & Engineering Invariants](#directory-layout-module-map--engineering-invariants)
- [Running Tests](#running-tests)

---

## Key Capabilities (`v6.1` Broadcast Suite)

| Feature | How It Works |
|---|---|
| **99% Local (0 Video AI Tokens)** | Downloads streams, auto-locates the CricClubs scorebox, scans 2–3.5 hr footage locally with keyframe-only FFmpeg + native macOS Apple Vision OCR, and renders with VideoToolbox hardware acceleration. |
| **No-Video Matchday Recap Reel (`recap`)** | When there is **no YouTube livestream**, builds a `16–22s` animated `1080×1920` Instagram Reel (`Slide 1: MVP` → `1 dedicated slide per Top Performer` → `Full-Time Scorecard & Sponsor CTA`) from player photos + NCCA scorecard or manual stats. Includes **4-Step Smart Face-Aware Reframing** (Apple Vision face + hair-crown mask + mirror-blurred edge extension so headers/docks never cover faces even on tight close-ups, selfies, or `16:9` photos), 3 configurable photo modes (`fullbleed` default, `blur-bg`, `cutout`), symmetric `780px` typography (`52px` player headers, `38px` scorecard names), Cover JPG, Caption, and optional `--slides` Carousel JPGs. |
| **Matchday Pack: Full Reel, `30s` Blitz & POTM Photo Reel (`v6`)** | `render` produces the Full Reel (`≤ 178s`) by default; pass `--pack` (or run `blitz` / `potm --photo <path>`) to also generate a `25–35s` Top-5 Explore Blitz reel and a Player of the Match spotlight reel with an animated HyperFrames player-photo hero card (`potm.html`) + matching `1:1` player-photo Cover JPG! |
| **Full-Screen `19.5:9` Safe Inset & Pure Squad Sub-Brand Accents (`v6.1`)** | `96px` horizontal safe margin (`safe_left_x: 96`) prevents full-screen `19.5:9` phone bezels on Instagram Reels from clipping left gold card borders; upper headers/crests (`y < 960`) center on `540px` (`x=96..984`) while lower scoreboards/cards (`x=96..908`) dodge IG's right-rail buttons. Each squad gets an 80% GSCC Maroon/Gold + 20% pure unblended signature accent across live Top Bar stripe/halo, 16:9 video frame rim, backdrop floodlights, `7.5%` lower crest watermark, lower card rim, and progress bar/playhead (Tigers Amber `#F59E0B`, Bulls Crimson `#EF4444`, ThunderCats Violet `#C084FC`, Bears Forest `#4ADE80`). |
| **Sponsor Slots, Interim Sponsor CTA & Pride-in-Defeat (`v6`)** | Built-in `sponsors.platinum` / `sponsors.gold` tiers across Intro, Innings Break, Outro & Caption, plus a 1-line `sponsor_cta` toggle (`"SPONSORSHIPS OPEN • Partner with GSCC"`) until sponsors sign. On tough losses, `"Pride in Defeat"` framing leads with GSCC's top standout performer above the honest scoreboard. |
| **Dynamic Broadcast Badges** | Automatically upgrades standard pills for big moments: `BOWLED!`, `CAUGHT & BOWLED`, `STUMPED!`, `RUN OUT!`, `3RD WICKET!`, `4TH WICKET!`, `HAT-TRICK!`, `ALL OUT!`, `BACK-TO-BACK 6!`, and `3 SIXES IN A ROW!`. |
| **Selection v2 (`≤ 178s` / `≤ 240s` Derby)** | Aligns all candidates before budgeting (missing/bulk-jump balls never waste slots); keeps 100% when everything fits; gently trims routine fours (`≥ 4.2s`) and sixes (`≥ 4.8s`) first when slightly over cap (`≤ 18s`); otherwise ranks by cricket drama (`wicket == six` at `80` base + set batters, partnerships broken, multi-wicket overs, hauls, back-to-back boundaries, death overs), protects must-keep anchors, enforces `≥ 30%` innings time & `≥ 25%` wickets floors, never caps bowler wickets, shares batting slots across teammates, and keeps dropped clips as `cut_for_budget` for instant `--enable` or `reselect`. |
| **Broadcast `-14 LUFS` Audio, 250s Beat & Transition SFX** | Prompts for music first (built-in continuous `250s` 124 BPM beat that never restarts mid-reel, custom `.mp3`/`.wav`/`.m4a`, or `none`), applies smooth `0.18s` clip audio fades, subtle synthesized `card_whoosh` transition SFX on Innings Break & Full-Time (`audio.enable_sfx`), high-passes and stem-levels quiet ground audio, automatically ducks music under crowd cheers/appeals, and masters to Instagram's `-14 LUFS` / `-1.5 dBTP` standard. |
| **Auto Instagram Captions & Single-Folder Guards** | Writes `<slug>_caption.txt` next to every reel (result, scores, standouts, full-match link, hashtags; `gscc-highlights caption <match>` regenerates it) and enforces a single canonical `utils/social/workspace/` + `utils/social/output/` layout (`paths.py` + `consolidate`). |
| **Two-Tier `1440p` HQ Cache & Instant Re-Renders** | Full-match `prepare` stays fast/compact at `720p`, while `render` streams only selected clips at up to **`1440p`/`1080p`**, caches raw slices in `hq_clips/` keyed independently of clip index/overlay text (so dropping or reordering clips never re-downloads from YouTube), downscales via `flags=lanczos` + subtle luma micro-sharpening (`CRF 18` / `8M`), and caches every segment in `rendered_clips/` (~2s music swaps, ~3–5s single-clip tweaks). |

---

## System Architecture

```mermaid
flowchart TB
    subgraph INPUTS["Inputs & Club Configuration"]
        YT["Match Video Source(s)<br/>--youtube URL | --video PATH (repeatable)<br/>2-3.5 hr streams, Part 1/Part 2, ?t= offset"]
        NCCA["NCCA Scorecard (Optional 3-Tier)<br/>--ncca-excel | --ncca-file | --ncca-json | --ncca<br/>(auto fallback: Ticker-Only Mode)"]
        CFG["GSCC Config & v2 Assets<br/>config/club.yaml | Inter-Variable.woff2<br/>Club + Squad Crests | assets/music/"]
    end

    subgraph PREPARE["Phase 1: Local Zero-Quota Scan — gscc-highlights prepare (0 AI Tokens)"]
        direction LR
        VIO["1. Video Ingest<br/>video_io.py<br/>yt-dlp + deno EJS<br/>source_part_N.mp4"]
        LOC["2. Ticker Auto-Locator<br/>ticker_locator.py<br/>OpenCV HSV red/navy<br/>18-frame median box"]
        OCR["3. Fast Scorebox OCR<br/>ticker_ocr.py<br/>FFmpeg -skip_frame nokey (4s)<br/>8-crop Apple Vision Fast<br/>CRR x overs disambiguation"]
        ALIGN["4. Parse, Align & Select v2<br/>ncca_parser, selector, clip_refiner<br/>Align first -> drama/fairness <= 178s<br/>Gentle trim + motion/audio lag refiner"]
        VIO --> LOC --> OCR --> ALIGN
    end

    CACHE_OCR[("ocr_readings.json<br/>Cached Score States<br/>(skips 3-min rescan)")]
    MANIFEST[("clips.json + preview_sheet.jpg<br/>models.py, preview.py<br/>Editable Manifest + Cut Reasons")]

    subgraph PINPOINT["Phase 2: Visual Delivery Pinpointing — filmstrips -> tweak (Solves 10-65s Scorer Lag)"]
        direction LR
        FS["5. Pitch Action Filmstrips<br/>filmstrip.py (0 AI Tokens)<br/>16-frame (4x4) JPEGs<br/>70s wickets / 32s boundaries"]
        VERIFY["6. Visual Delivery Check<br/>AI Chat (SKILL.md) or Human<br/>~15-25 small JPEGs (< 0.5% quota)<br/>Run-up -> release -> shot/out -> umpire"]
        TWEAK["7. Lock Bounds, Framing & Cut<br/>cli.py tweak / reselect / framing<br/>--trim, --shift, --drop, --enable<br/>--result, --potm, --performer, --music"]
        FS --> VERIFY --> TWEAK
    end

    subgraph RENDER["Phase 3: Cached v6.1 9:16 Broadcast Render — gscc-highlights render (0 AI Tokens)"]
        direction LR
        OVL["8. v6.1 Overlays & HyperFrames<br/>overlays.py, hf_cards.py<br/>2.4s Intro/Break/Outro + Squad Accents +<br/>96px Safe Inset + Gold Chase Pill"]
        ENC["9. Two-Tier Cached HQ Encode<br/>renderer.py (hq_clips + rendered_clips)<br/>Index-free raw HQ cache + SHA-256 v6.1<br/>1440p fetch + 0.8s slide-in + 0.25s dips"]
        MIX["10. Audio Master, SFX & Cover<br/>audio.py, renderer.py, captions.py<br/>250s beat + card_whoosh SFX + ducking<br/>-14 LUFS + 1:1 Cover JPG + Caption"]
        OUT(["Final Reel, Cover & Caption<br/>output/&lt;slug&gt;_reel.mp4 (<= 178s)<br/>_cover.jpg (1:1) + _caption.txt"])
        OVL --> ENC --> MIX --> OUT
    end

    YT --> VIO
    NCCA --> ALIGN
    CFG -.-> ALIGN
    CFG -.-> OVL
    CFG -.-> MIX
    OCR -.-> CACHE_OCR
    CACHE_OCR -.-> OCR
    ALIGN --> MANIFEST
    MANIFEST --> FS
    TWEAK -.-> MANIFEST
    TWEAK --> OVL
```

### End-to-End Pipeline Stages

| Stage | Module | Execution & Quota | Input → Output |
|---|---|---|---|
| **1. Match Metadata & Events** | `ncca_parser.py` | Local (0 tokens) | NCCA `.xlsx` / `.html` / `.json` / URL → `MatchInfo` + `list[BallEvent]` (50/100 milestones & winning shot tagged) |
| **2. Video Ingest** | `video_io.py` | Local (`yt-dlp` + `deno` + `static-ffmpeg`, 0 tokens) | 1+ YouTube URLs / MP4s → `list[VideoPart]` (`source_part_N.mp4`, resolution, fps, `?t=` offset) |
| **3. Ticker Auto-Detection** | `ticker_locator.py` | Local OpenCV HSV heuristics (0 tokens) | 18 sampled frames → `TickerBoxes(center_box, left_wing, right_wing)` |
| **4. Fast Scorebox OCR** | `ticker_ocr.py` | Local FFmpeg + Apple Vision (0 tokens) | Keyframe-only 4s crop → inner pixel-diff (`2.5`) → 8-crop batched Apple Vision `Fast` → `ocr_readings.json` |
| **5. Align & Selection v2** | `selector.py`, `ticker_ocr.py` | Local deterministic DP/monotonic match (0 tokens) | Strict GSCC filtering + dynamic badges + align-before-select → Selection v2 (`≤ 178s` / `≤ 240s` derby, gentle trim-first, fairness floors) |
| **6. Initial Lag Estimate** | `clip_refiner.py`, `preview.py` | Local 1fps diff + `>300Hz` cheer + 2fps motion burst (0 tokens) | Rough `[start_sec, end_sec]` + `clips.json` (incl. `cut_for_budget` reasons) + `preview_sheet.jpg` |
| **7. Action Filmstrips** | `filmstrip.py` | Local OpenCV + Pillow (0 tokens) | 16-frame pitch-focused JPEGs (`70s` wicket lookback / `32s` boundary lookback) in `filmstrips/` |
| **8. Visual Delivery Pinpointing** | AI Agent (via `SKILL.md`) or Human | ~15–25 small JPEGs (`< 0.5%` video quota; 0 CLI) | Visually verified bowler run-up → ball release → shot/wicket → umpire signal locked via `tweak --trim` |
| **9. Cached `v6.1` Broadcast Render** | `hf_cards.py`, `overlays.py`, `framing.py`, `captions.py`, `renderer.py` | Local HyperFrames + Pillow + FFmpeg VideoToolbox (0 tokens) | `2.4s` HyperFrames Intro/Break/Outro with `96px` full-screen safe inset & pure squad accents, brand backdrop, gold chase pill, 250s beat + transition SFX, `-14 LUFS` ducked mix, 1:1 Cover JPG → `utils/social/output/<slug>_reel.mp4`, `_cover.jpg`, `_caption.txt` |

---

## Prerequisites & One-Time Setup (macOS)

> **Platform note:** macOS (Intel or Apple Silicon) is required for native Apple Vision OCR (`pyobjc-framework-Vision`). All dependencies install from prebuilt binary wheels—**no Xcode Command Line Tools or Homebrew builds required**.

```bash
# 1. Install uv (manages Python 3.12 automatically) and deno (YouTube JS runtime for yt-dlp)
curl -LsSf https://astral.sh/uv/install.sh | sh
curl -fsSL https://deno.land/install.sh | sh -s -- -y

# 2. Install Python 3.12 + locked prebuilt dependencies inside this folder
cd utils/social/highlight-reel
~/.local/bin/uv sync --python 3.12 --extra dev

# 3. Verify setup (auto-downloads prebuilt static-ffmpeg once & generates default_hype_beat.wav)
~/.local/bin/uv run gscc-highlights music
```

*(If `uv` is already on your `PATH`, you can run `uv` instead of `~/.local/bin/uv` in all commands below.)*

---

## How to Run: AI Chat vs. Terminal CLI

### Option 1: Via AI Chat (Recommended)

Open this repository in Antigravity or Claude Code (which loads [`.agent/skills/gscc-highlights/SKILL.md`](../../../.agent/skills/gscc-highlights/SKILL.md)) and paste:

```text
Make a GSCC highlights reel for this match:
- YouTube: https://www.youtube.com/watch?v=<VIDEO_ID>&t=<START_SEC>s
- NCCA Scorecard: https://www.nccacricket.org/NCCA/results/<MATCH_TOKEN>
  (or local Export Excel path: ~/Downloads/match_export.xlsx)
- Music: default_hype_beat.wav (or "none" for Instagram native audio, or "/path/to/song.mp3")
```

**Why AI Chat is recommended:**
- 99% of the work (download, OCR scan, alignment, filmstrips, rendering) still runs 100% locally (`0` video tokens).
- Live scorers typically update CricClubs **10–25s late on boundaries** and **30–65s late on wickets**, so the AI inspects only ~15–25 compact JPEG filmstrips (`< 0.5%` of raw video quota) to lock exact bowler run-up → ball release → boundary/wicket → umpire signal timestamps automatically.
- Follow-up edits work in plain English (*"drop clip 3, extend clip 10 by 2s, update POTM to Sharan CK, switch music to none"*), and per-clip caching re-renders only changed clips in seconds.

### Option 2: Direct Terminal CLI (0 AI Tokens)

```bash
cd utils/social/highlight-reel

# 1. List available tracks in assets/music/ (drop any .mp3/.wav/.m4a here)
~/.local/bin/uv run gscc-highlights music

# 2. Scan video & align highlights (repeat --youtube for split Part 1 / Part 2 streams)
~/.local/bin/uv run gscc-highlights prepare \
  --youtube "https://www.youtube.com/watch?v=f6qHjFrW7Iw&t=475s" \
  --ncca-excel ~/Downloads/match_export.xlsx

# 3. Generate 16-frame pitch-focused action filmstrips and visually verify delivery times
~/.local/bin/uv run gscc-highlights filmstrips workspace/<match_slug>
open workspace/<match_slug>/filmstrips/

#    (Optional: 1-second micro-zoom for a tricky wicket)
~/.local/bin/uv run gscc-highlights filmstrips workspace/<match_slug> \
  --clip 14 --window 7870:7884

# 4. Lock exact bowler release -> shot/wicket -> umpire signal timestamps (and optional scorecard metadata)
~/.local/bin/uv run gscc-highlights tweak workspace/<match_slug> \
  --trim 1=622.5:627.3 \
  --trim 2=814.8:819.6 \
  --drop 3

# 5. Render final 1080x1920 Instagram Reel + 4:5 Cover JPEG (add --cleanup to delete raw source MP4s)
~/.local/bin/uv run gscc-highlights render workspace/<match_slug>
```

Outputs are written to `utils/social/output/<match_slug>_reel.mp4`, `utils/social/output/<match_slug>_cover.jpg`, and `utils/social/output/<match_slug>_caption.txt`.

#### One-Command Fast Preview (`run`)

To generate an immediate rough-draft Reel without manual filmstrip review:

```bash
~/.local/bin/uv run gscc-highlights run \
  --youtube "https://youtu.be/eVBiHW4CItg?t=900" \
  --music default_hype_beat.wav
```

*(Note: because live scorers frequently tap wickets 30–65 seconds late, running `filmstrips` + `tweak` before posting to `@goldenstate_cc` is strongly recommended.)*

---

## No-Video Matchday Recap Reel (`gscc-highlights recap`)

When a GSCC match has **no YouTube livestream**, use `gscc-highlights recap` to turn player photos + match stats (or an NCCA scorecard) into a `16–22s` animated `1080×1920` Instagram Reel (plus `1:1` Cover JPG, Instagram Caption, and optional `--slides` Carousel JPGs):

- **Slide Flow:** Slide 1 = **MVP / Player of the Match** (also exported as `<slug>_recap_cover.jpg`) → Slide 2..N = **one dedicated full-screen slide per Top Performer** → Final Slide = **Symmetric `540px`-centered Full-Time Scorecard & Sponsor CTA** (with large `38px` ExtraBold player names, two-line right-aligned stat stacks, and automatic 4-standout layout support).
- **3 Configurable Photo Background Modes (`--bg-mode` / `render.recap_bg_mode`):**
  1. `fullbleed` (**#1 Default**): Preserves the original outdoor ground background sharply with **4-Step Smart Face-Aware Reframing** (native Apple Vision face detection + foreground hair-crown mask + seamless mirror-blurred sky/ground extension) so headers and stat docks never collide with a player's face even on close-ups, selfies, or `16:9` horizontal photos.
  2. `blur-bg` (**#2 Option**): DSLR `f/1.4` Portrait Bokeh + subtle squad color wash on the outdoor background while keeping the player and bat sharp.
  3. `cutout` (**#3 Option**): 3D Studio Cutout over a directional GSCC/Squad stadium spotlight + faint crest watermark + hollow-stroke stat typography.
- **Per-player overrides:** Append `| fullbleed`, `| blur-bg`, or `| cutout` inside any `--mvp` / `--performer` spec if you ever want a specific slide to use a different mode.

```bash
cd utils/social/highlight-reel

# Manual stats + player photos (works with batting, bowling O-M-R-W, or all-rounders)
~/.local/bin/uv run gscc-highlights recap \
  --gscc-team "GSCC Tigers" \
  --opponent "All Stars Lions & Cubs" \
  --result "GSCC Tigers won by 3 Wickets" \
  --series "2026 Winter T20 WB-D2" --date "Nov 15, 2026" --venue "Ortega Park" \
  --innings "All Stars Lions & Cubs: 145/10 (19.2)" \
  --innings "GSCC Tigers: 146/7 (19.0)" \
  --mvp "Shraddhan Jain | 50 (30) 4x4, 3x6 | 4 - 1 - 30 - 4 | /path/to/mvp.jpg" \
  --performer "Ritesh Agrawal | 50 (31) 4x4, 3x6 | /path/to/p2.jpg" \
  --performer "Vinay Raghavan | 4 - 1 - 37 - 4 | /path/to/p3.jpg" \
  --bg-mode fullbleed \
  --music default_hype_beat.wav \
  --slides

# Or auto-populate scores & top performers directly from an NCCA scorecard:
~/.local/bin/uv run gscc-highlights recap \
  --ncca-excel ~/Downloads/match_export.xlsx \
  --mvp-photo /path/to/mvp.jpg \
  --performer-photo "Ritesh Agrawal=/path/to/p2.jpg" \
  --performer-photo "Vinay Raghavan=/path/to/p3.jpg" \
  --bg-mode fullbleed
```

---

## NCCA Scorecard Sources (Browser Automation + Fallback)

`nccacricket.org` is a client-rendered Next.js app (and occasionally serves a Cloudflare verification gate to automated HTTP/headless clients). The pipeline handles this across 5 tiers:

| Flag | Source | Notes |
|---|---|---|
| `--ncca-json <file.json>` | **Automatic in AI Chat.** The `/gscc-highlights` skill opens the NCCA URL with the built-in browser agent, reads the rendered Scorecard & Ball-by-Ball tabs, and writes `workspace/<slug>/ncca_match.json`. | Zero manual downloads; preserves pre-computed `score_runs_after` on highlight-only JSONs. |
| `--ncca <url>` | Live NCCA results URL (CLI). | Tries direct HTTP, then automatically launches local Chrome via `puppeteer-core` (`--browser-ncca`) to capture the rendered scorecard/commentary. If blocked by Cloudflare or empty, **prompts interactively** for Excel/HTML (with how-to steps) or Ticker-Only mode (or falls back in `--non-interactive` mode). |
| `--ncca-excel <file.xlsx>` | **Recommended offline input.** Open the NCCA match page → **Info** tab → click **Export Excel**. | Zero Cloudflare friction; gives official match metadata, player names, milestones, and ball-by-ball events. |
| `--ncca-file <file.html>` | Browser-saved (`Cmd+S`) NCCA **Ball by Ball** tab HTML (wait for deliveries to load first). | Full offline parsing via BeautifulSoup (handles inline formatting spans from Next.js DOM). |
| *(omitted)* | **Ticker-Only Mode** | Infers boundaries (`+4`/`+6`), wickets, and batters/bowlers directly from the video's CricClubs ticker wings, and auto-derives Outro `GSCC STANDOUTS` directly from selected clips. |

*(NCCA wall-clock timestamps are intentionally ignored because post-match scorer edits overwrite wall-clock times in batches; video synchronization always anchors to score/over transitions on the stream ticker.)*

---

## CLI Reference

Run commands from `utils/social/highlight-reel/` with `uv run gscc-highlights <subcommand> [options]` (or from repo root via `uv --directory utils/social/highlight-reel run gscc-highlights ...`). Global flags (before subcommand): `--config <path>` loads an alternate YAML config; `--neutral` loads [`config/neutral.yaml`](config/neutral.yaml) for clean non-GSCC / neutral broadcast branding (zero GSCC logos, handles, sponsor CTAs, or `#GSCC` hashtags).

### Subcommand Overview

| Subcommand | Purpose |
|---|---|
| `prepare` | Downloads/probes video(s), locates score ticker, runs Apple Vision OCR, aligns all NCCA/Ticker-Only events first, runs Selection v2 (`≤ 178s` / `≤ 240s` derby), refines kept clips, and creates `clips.json` & `preview_sheet.jpg`. |
| `filmstrips` | Generates 16-frame pitch-focused timestamped action strips in `utils/social/workspace/<slug>/filmstrips/` for delivery-to-shot/wicket verification. |
| `tweak` | Applies shifts, exact trims, drops/enables (auto-refines restored `cut_for_budget` clips), headline/subtext/badge overrides, match scorecard metadata updates, or music changes to `clips.json` and refreshes `preview_sheet.jpg`. |
| `reselect` | Re-runs Selection v2 on an existing workspace's `clips.json` (e.g. `--max-duration 90` or `178`) without re-running OCR, toggling `cut_for_budget` clips and refreshing `preview_sheet.jpg`. |
| `framing` | Shows, re-detects (`--reanalyze`), or manually overrides (`--height`/`--center`) the per-match video crop window (`framing.json` + `framing_preview.jpg`). |
| `render` | Composites and encodes `utils/social/output/<slug>_reel.mp4` (`1080×1920`, `30fps`, `≤ 178s` / `≤ 240s` derby, `-14 LUFS`), `<slug>_cover.jpg`, and `<slug>_caption.txt` (pass `--pack` + `--potm-photo` to also emit Blitz + POTM reels). |
| `blitz` | Renders a punchy `~25–35s` Top-5 Explore Blitz reel (`<slug>_blitz_30s_reel.mp4` + cover + caption) from cached `clips.json` (`0` extra OCR). |
| `potm` | Renders a Player of the Match spotlight reel (`<slug>_potm_<player>_reel.mp4`) featuring `--photo <path>` on an animated HyperFrames hero card (`potm.html`) + matching `1:1` player-photo Cover JPG + caption. |
| `recap` | **No-Video Matchday Recap Reel (`16–22s`)**: When a match has no YouTube stream, builds an animated `1080×1920` reel from player photos + NCCA scorecard or manual stats (`Slide 1: MVP` → `1 Slide per Top Performer` → `Centered Scorecard & Sponsor CTA`), with Smart Face-Aware Reframing (`--bg-mode fullbleed|blur-bg|cutout`), Cover JPG, Caption, and optional `--slides` Carousel JPGs. |
| `caption` | (Re)writes `utils/social/output/<slug>_caption.txt` (result, scores, standouts, full-match link, hashtags) without re-rendering video. |
| `consolidate` | Merges any stray `workspace/` or `output/` folders into the single canonical `utils/social/workspace/` and `utils/social/output/` (dry-run by default; pass `--apply` to move). |
| `run` | Convenience command combining `prepare` and `render` back-to-back. |
| `music` | Synthesizes `default_hype_beat.wav` if missing and lists all available tracks in `assets/music/`. |

### `prepare` (and `run`) Flags

| Flag | Default / Type | Description |
|---|---|---|
| `--youtube URL` | Repeatable | YouTube match URL (`?t=900` sets initial scan offset). Pass multiple times for split Part 1 / Part 2 streams. |
| `--video PATH` | Repeatable | Local `.mp4`/`.mov` path (referenced directly without copying). Combinable with `--youtube`. |
| `--ncca URL` | Optional | Live NCCA results URL (auto falls back to Ticker-Only Mode if Cloudflare blocks CLI). |
| `--ncca-excel PATH` | Optional | NCCA **Export Excel (`.xlsx`)** scorecard file (recommended offline NCCA input). |
| `--ncca-file PATH` | Optional | Browser-saved (`Cmd+S`) NCCA Ball-by-Ball HTML file. |
| `--ncca-json PATH` | Optional | Structured NCCA or CricHeroes match JSON file. |
| `--mode` | `gscc-only` | `gscc-only` or `both`. Auto-switches to `both` on intra-club GSCC-vs-GSCC derbies or when `--player` is set. |
| `--player NAME` | Optional | Filter highlights to a single player (flexible name match, e.g. `"Partha Choudhary"`). |
| `--role` | `all` | Event scope filter: `all`, `batting` (4s/6s/50/100/winning shot, excludes dismissals), or `bowling` (wickets). |
| `--innings` | Optional | Limit highlights & OCR scan to a single innings (`1` or `2`). Innings 1 automatically stops OCR at the 2nd-innings reset. |
| `--music CHOICE` | Interactive | Filename in `assets/music/`, full path to custom `.mp3`/`.wav`/`.m4a`, or `none` (ground audio only). |
| `--start-time SEC` | From `?t=` / `0` | Seconds to skip pre-match warmup before OCR scanning. |
| `--end-time SEC` | Optional | Optional end offset in seconds (trims YouTube download when supported and bounds OCR scan). |
| `--download-range START-END` | Optional | Download only a time slice of the YouTube stream (e.g. `0-95m`, `0-5700`, `1:25:00-end`) for single-innings reels; auto-falls back if stream is `post_live`, and keeps HQ clip timestamps aligned via `source_trim_offset_sec`. |
| `--ticker-box X,Y,W,H` | Auto-detected | Manual center scorebox pixel bounds for non-standard stream graphics. |
| `--max-duration SEC` | `178.0` (`240.0` derby) | Hard maximum reel duration in seconds (under Instagram's 3:00 limit; includes intro, innings break, and outro). |
| `--title TEXT` | Auto | Override match title displayed on Intro Card and Top Broadcast Bar. |
| `--cookies-from-browser` | Optional | Pass browser cookies (`chrome`, `safari`) to `yt-dlp` for unlisted/throttled streams. |
| `--non-interactive` | `false` | Skip interactive music prompt (uses `--music` or default beat). |
| `--rescan-ocr` | `false` | Ignore `ocr_readings.json` cache and re-run Apple Vision OCR scan. |
| `--browser-ncca` / `--no-browser-ncca` | `true` | Automatically launch local Chrome via `puppeteer-core` when `--ncca` returns a client-rendered shell. |
| `--allow-ticker-fallback` / `--no-allow-ticker-fallback` | `true` | Automatically fall back to Ticker-Only OCR mode if NCCA fetch fails in `--non-interactive` mode (interactive runs prompt for Excel/HTML or Ticker-Only). |

*(Additional `run`-only flags: `--output PATH`, `--cleanup`.)*

### `filmstrips` Flags

| Flag | Default / Type | Description |
|---|---|---|
| `match_dir` | Positional | Path to `workspace/<match_slug>`. |
| `--clip ID` | Repeatable (all) | Limit generation to specific clip ID(s). |
| `--window START:END` | Optional | Tight micro-zoom window in seconds (e.g., `--window 10929:10944` gives ~1s frame spacing across 16 frames). |
| `--frames N` | `16` | Number of frames rendered on the 4-column grid. |
| `--full-frame` | `false` | Disable gentle pitch-band crop (`y=12%..76%, x=5%..95%`). |

### `tweak` Flags

| Flag | Example | Description |
|---|---|---|
| `match_dir` | `workspace/<slug>` | Path to match workspace directory. |
| `--shift ID=DELTA` | `--shift 4=-8` | Shift `start_sec` and `end_sec` of clip `ID` by `DELTA` seconds. Repeatable. |
| `--trim ID=START:END` | `--trim 10=7692.5:7700.0` | Set exact bounds, enable clip, and mark status `ok (high)`. Repeatable. |
| `--drop ID` | `--drop 13` | Disable clip `ID` without deleting it from `clips.json`. Repeatable. |
| `--enable ID` | `--enable 5` | Re-enable a disabled, `bulk_jump`, or `cut_for_budget` clip (automatically refines restored budget-cut clips). Repeatable. |
| `--headline ID=TEXT` | `--headline "21=Clutch Run Out!"` | Override bold hero headline on the lower callout card. Repeatable. |
| `--subtext ID=TEXT` | `--subtext "21=Direct hit from cover"` | Override detail text line on the lower callout card. Repeatable. |
| `--badge ID=TEXT` | `--badge "10=MASSIVE SIX"` | Override colored event pill (`MAXIMUM 6`, `WICKET!`, `RUN OUT!`, `FOUR!`, `HALF CENTURY 50*`, etc.). Repeatable. |
| `--title TEXT` | `--title "GSCC Bulls vs Monks"` | Override match title on Intro and Top Broadcast Bar. |
| `--result TEXT` | `--result "GSCC Bulls won by 6 Wickets"` | Override final match result on the Full-Time Scorecard (automatically switches status pill to `FULL TIME`). |
| `--potm NAME` | `--potm "Sharan CK"` | Override Player of the Match badge on the Full-Time Scorecard. |
| `--performer TEXT` | `--performer "Sharan CK 77* (47)"` | Set `GSCC STANDOUTS` rows on the Outro (`BAT`/`BOWL` tags auto-detected). Repeatable. |
| `--series TEXT` | `--series "2026 Winter T20 WB-D3"` | Override tournament/series label on Intro, Top Bar, and Outro. |
| `--date TEXT` | `--date "Nov 14, 2026"` | Override match date label. |
| `--venue TEXT` | `--venue "East Avenue Middle School"` | Override venue label on Intro. |
| `--youtube-url URL` | `--youtube-url "https://youtu.be/..."` | Attach/override Part 1 source YouTube URL for two-tier `1440p`/`1080p` HQ clip fetch. |
| `--music CHOICE` | `--music none` | Update saved music choice in `clips.json`. |

### `render` Flags

| Flag | Default | Description |
|---|---|---|
| `match_dir` | Positional | Path to `workspace/<match_slug>`. |
| `--music CHOICE` | From `clips.json` | Override music for this render without re-encoding cached video clips (~2s audio remux!). |
| `--output PATH` | `output/<slug>_reel.mp4` | Custom output MP4 path (`*_cover.jpg` is saved right beside it). |
| `--framing MODE` | From `club.yaml` (`auto`) | `auto` detects action position once per match (`framing.json`) and crops up to `800px` tall; `full` keeps the whole `16:9` frame. |
| `--hq` / `--no-hq` | `true` | Automatically fetch selected highlight clips directly at `1080p`/`1440p` from YouTube when local proxy is `720p`. |
| `--hq-url URL` | From `clips.json` | Optional one-off YouTube URL override for `1440p`/`1080p` HQ clip fetching. |
| `--cookies-from-browser` | Optional | Browser cookies (`chrome`, `safari`) for HQ YouTube clip fetch on restricted streams. |
| `--pack` | `false` | Also render the `~30s` Top-5 Explore Blitz reel AND the Player of the Match spotlight reel from cached clips. |
| `--potm-photo PATH` | Optional | Player portrait/action photo used on the animated HyperFrames POTM hero card + `1:1` POTM Cover JPG when running `--pack`. |
| `--potm-player NAME` | Auto POTM | Override which GSCC player is featured in the POTM reel when running `--pack`. |
| `--no-cache` | `false` | Ignore `rendered_clips/` cache and re-encode every clip fresh. |
| `--cleanup` | `false` | Delete downloaded `source_part_*.mp4` files after verifying the output MP4. |

### `potm` Flags (Player Spotlight / POTM Reel)

| Flag | Default / Type | Description |
|---|---|---|
| `match_dir` | Positional | Match slug or path to `workspace/<match_slug>`. |
| `--photo PATH` | Optional | Player photo featured inside the gold medallion on the animated HyperFrames hero card (`potm.html`) and exported 1:1 as Cover JPG. |
| `--player NAME` | Auto POTM | Override which player is featured in the spotlight reel. |
| `--role` | `all` | Filter spotlight clips & hero stat card by role: `all`, `batting` (excludes dismissals; adds Strike Rate column), or `bowling`. |
| `--max-clips N` | `8` | Maximum clips in the spotlight reel (`0` = include all matching clips). |
| `--pill TEXT` | Auto | Override top pill label on the hero card (e.g. `"BATTING HIGHLIGHTS"`, `"BOWLING SPELL"`). |
| `--no-tighten` | `false` | Keep exact visually-trimmed clip windows from `clips.json` without auto-tightening. |
| `--music CHOICE` | From `clips.json` | Track in `assets/music/`, custom file path, or `none`. |
| `--output PATH` | `output/<slug>_potm_<player>_reel.mp4` | Custom output MP4 path (`_cover.jpg` and `_caption.txt` are written beside it). |
| `--hq` / `--no-hq` | `true` | Enable/disable `1080p`/`1440p` HQ clip fetch (automatically skipped on `post_live` streams). |
| `--no-cache` | `false` | Ignore cached segments and re-encode fresh. |

### `recap` Flags (No-Video Matchday Recap Reel)

| Flag | Default / Type | Description |
|---|---|---|
| `--mvp SPEC` | Repeatable/Single | MVP spec: `"Name \| 50 (30) 4x4, 3x6 \| 4-1-30-4 \| /path/photo.jpg [\| bg_mode]"` (batting, bowling `O-M-R-W` or `W/R (ov)`, or both). |
| `--performer SPEC` | Repeatable | Additional top-performer slide(s) in the same pipe-delimited format as `--mvp`. |
| `--ncca-excel / --ncca-file / --ncca-json / --ncca` | Optional | Auto-extract match metadata, innings totals, MVP, and top performers directly from an NCCA scorecard. |
| `--mvp-photo PATH` | Optional | Attach/override photo for the NCCA-extracted MVP slide. |
| `--performer-photo "Name=PATH"` | Repeatable | Attach/override photo(s) for NCCA-extracted top performers by name. |
| `--gscc-team / --opponent / --title / --result` | Optional | Match identity and result headline (e.g., `"GSCC Tigers won by 3 Wickets"`). |
| `--innings TEXT` | Repeatable | Scoreboard innings row(s), e.g. `"All Stars Lions & Cubs: 145/10 (19.2)"` and `"GSCC Tigers: 146/7 (19.0)"`. |
| `--series / --date / --venue` | Optional | Optional match metadata displayed on the Final Scorecard slide and Instagram caption. |
| `--bg-mode` | `fullbleed` | Photo background style: `fullbleed` (#1 default, Smart Face-Aware Reframing), `blur-bg` (#2 DSLR bokeh), or `cutout` (#3 3D studio spotlight). |
| `--slides` | `false` | Also export standalone `1080×1920` JPEG Carousel Slides (`*_slide_01_mvp.jpg` … `*_slide_NN_scorecard.jpg`) alongside the MP4, Cover JPG, and Caption. |
| `--music CHOICE` | From `club.yaml` | Track in `assets/music/`, custom audio file path, or `none`. |
| `--output PATH` | `output/<slug>_recap_reel.mp4` | Output MP4 path (`_cover.jpg`, `_caption.txt`, and optional `_slide_*.jpg` are written beside it). |
| `--no-cache` | `false` | Force fresh background preparation and HyperFrames slide re-render. |

---

## Configuration & Customization (`config/club.yaml`)

All branding, squad crests, typography, pacing, motion timings, broadcast loudness targets, and Instagram Safe Zones live in [`config/club.yaml`](config/club.yaml)—no code changes required:

```yaml
club:
  name: "Golden State Cricket Club"
  instagram_handle: "@goldenstate_cc"
  logo_path: "assets/logos/gscc_logo.png"
  squad_logos:
    tigers: "assets/logos/gscc_tigers.png"
    bulls: "assets/logos/gscc_bulls.png"
    thundercats: "assets/logos/gscc_thundercats.png"
    bears: "assets/logos/gscc_bears.png"
  font_variable_path: "assets/fonts/Inter-Variable.woff2"
  colors:
    maroon_primary: "#8C1D18"
    crimson_signal: "#D92B2B"
    crimson_glow: "#9E1B1B"
    gold_accent: "#C9A227"
    gold_soft: "#E9C86B"
    obsidian_deep: "#0E0C0B"

paths:
  workspace_dir: "../workspace"    # Shared GSCC/utils/social/workspace/ (gitignored)
  output_dir: "../output"          # Shared GSCC/utils/social/output/ (gitignored)

selection:
  default_mode: "gscc-only"
  max_duration_sec: 178.0          # Under Instagram 3:00 Reels limit
  derby_max_duration_sec: 240.0    # Extended cap for rare intra-club GSCC derbies
  target_duration_sec: 170.0
  intro_sec: 2.4
  innings_break_sec: 2.8
  outro_sec: 5.5
  card_transition_sec: 0.25
  transition_sec: 0.0
  priority_weights: { hundred: 100, winning_shot: 96, fifty: 92, six: 80, wicket: 80, four: 55 }
  min_innings_share: 0.30
  min_wicket_share: 0.25
  min_wickets_for_floor: 4
  first_player_bonus: 6
  multi_shot_batter_first_bonus: 10
  batter_diminishing_penalties: [0, 0, 0, -12, -22, -32]  # batting boundaries only; bowlers never capped
  squeeze_before_drop: true        # gently trim routine 4s (>=4.2s) & 6s (>=4.8s) if <=18s over cap
  squeeze_max_overage_sec: 18.0
  min_four_sec: 4.2
  min_six_sec: 4.8

audio:
  music_db: -11.0
  crossfade_sec: 0.18
  target_lufs: -14.0
  true_peak_db: -1.5
  ground_target_lufs: -19.0
  enable_ducking: true
  enable_sfx: true                 # subtle synthesized card_whoosh on Innings Break & Full-Time

render:
  framing_mode: auto
  intro_backdrop: sharp
  intro_crop_top: 0.76             # crops out baked-in bottom scoreboard on intro
  card_engine: hyperframes         # animated intro/break/outro (auto-falls back to pillow)
  card_reveal_delay_sec: 0.8
  card_slide_sec: 0.32
  export_cover_jpg: true
  hq_clip_fetch: true
  hq_max_height: 1440
  sharpen_amount: 0.42
  video_bitrate: "8M"
  crf: 18
  recap_bg_mode: "fullbleed"       # No-video recap default: fullbleed | blur-bg | cutout
  recap_mvp_sec: 5.0               # Slide 1 (MVP) hold duration
  recap_performer_sec: 4.0         # Each additional top performer slide duration
  recap_scorecard_sec: 5.5         # Final Scorecard & Sponsor CTA slide duration
  recap_export_slides: false       # Set true (or pass --slides) to also export standalone Carousel JPGs
```

- **Custom Music:** Drop any `.mp3`, `.wav`, or `.m4a` file into `assets/music/`. It automatically appears in `gscc-highlights music` and interactive prompts.
- **Custom Logos & Fonts:** Bundled `assets/fonts/Inter-Variable.woff2` and `assets/logos/*.png` work out of the box and can be swapped anytime via `club.yaml`.
- **Instagram Safe Zones (`19.5:9` Full-Screen Safe):** Configured under `render:` (`safe_top_y: 220`, `video_y: 520`, `video_height: 608`, `safe_bottom_y: 1480`, `safe_left_x: 96`, `safe_right_x: 910`). Prevents both `19.5:9` full-screen side-bezel clipping (`x < 96`) and right-rail button overlap (`x > 910`). Verified automatically by unit tests.
- **Sponsorship & Interim CTA (`club.yaml`):** Toggle `sponsor_cta.enabled: true/false` for the `"SPONSORSHIPS OPEN"` Outro badge + caption line, or populate `sponsors.platinum` / `sponsors.gold` when partners sign.

---

## Workspace, Caching & Disk Management

Each match creates a gitignored workspace folder alongside the final rendered Reel and Instagram Cover inside the shared **`utils/social/`** directories:

```text
utils/social/workspace/<match_slug>/
├── source_part_1.mp4          # Downloaded YouTube stream (~1.2–2.3 GB for 2–3.5 hr 720p)
├── ocr_readings.json          # Cached Apple Vision score transitions (skips 3-min rescan)
├── clips.json                 # Editable ProjectManifest (timestamps, scores/reasons, metadata, music)
├── framing.json               # Cached per-match action crop window (+ framing_preview.jpg)
├── preview_sheet.jpg          # Contact sheet of selected clips + cut_for_budget summary
├── filmstrips/                # 16-frame full-frame action JPEGs (clip_XX.jpg, zoom strips)
├── hyperframes/               # Cached rendered HyperFrames intro / innings break / outro cards
├── hq_clips/                  # Index-independent cached raw 1440p/1080p slices (never re-downloaded on reorder/drop)
├── overlays/                  # Cached v6.1 Pillow RGBA PNG layers & static brand backdrop
└── rendered_clips/            # SHA-256 cached 9:16 segment MP4s + synthesized SFX (instant tweaks & ~2s music swaps)

utils/social/output/
├── <match_slug>_reel.mp4      # Final 1080x1920 @ 30fps Instagram Reel (<= 178s, ~-14 LUFS)
├── <match_slug>_cover.jpg     # Clean 1080x1920 cover centered for Instagram's 4:5 profile grid
└── <match_slug>_caption.txt   # Ready-to-paste Instagram caption, standouts, full-match link & hashtags
```

- **While tweaking clips:** Keep `utils/social/workspace/<match_slug>/` intact so `ocr_readings.json` and `rendered_clips/` keep iterations near-instant. All CLI subcommands (`filmstrips`, `tweak`, `framing`, `render`) accept either a bare `<match_slug>` or full path.
- **After posting:** Reclaim gigabytes while keeping `utils/social/output/<match_slug>_reel.mp4` by passing `--cleanup` to `render` (deletes `source_part_*.mp4`) or deleting `utils/social/workspace/<match_slug>/`.
- Both `utils/social/workspace/` and `utils/social/output/` are gitignored at repo root so large media binaries never enter git history.

---

## AI Quota Breakdown & Verified Benchmarks

### Token Cost Breakdown

| Task | AI Tokens Used | Engine |
|---|---|---|
| Downloading 2–3.5 hr YouTube livestream | **0** | Local `yt-dlp` + `deno` |
| Auto-locating score ticker & scanning 3.5 hrs of video | **0** | Local FFmpeg (`-skip_frame nokey`) + Apple Vision OCR |
| Aligning NCCA events & building 16-frame action filmstrips | **0** | Local Python + OpenCV + Pillow |
| Visual delivery pinpointing (AI Chat mode) | **Very Low (~15–25 small JPEGs)** | `< 0.5%` of raw video cost; safe across an entire season |
| Rendering `v2` Broadcast Reel, `-14 LUFS` mix & `4:5` cover | **0** | Local Pillow + FFmpeg VideoToolbox |
| Pure Terminal CLI mode (manual filmstrip review) | **0 total** | 100% local/offline execution |

### Verified Real-Match Benchmarks (`v2`–`v5`)

Tested end-to-end on an Intel MacBook Pro (Core i5-8259U, macOS 15, ~2.5–3.5 min local OCR scan):

| Match | Stream Length & Camera | Highlights Found & Pinpointed | Final Reel Output |
|---|---|---|---|
| **All Stars Lions & Cubs vs GSCC Tigers** (2026 Winter T20 WB-D2, `v5`) | 3h 12m stream (`720p` scan proxy + two-tier HQ clip cache), full NCCA JSON + Selection v2 + HyperFrames `v5` | 23 in-video GSCC events (10 wickets incl. Shraddhan `4/13`, Vinay `4/37`, all-out + Ritesh `50 (31)`, back-to-back 6s) | `169.9s` (`2m 49.9s`, `≤ 178s`), `1080×1920 @ 30fps`, `166.0 MB` + 1:1 Cover JPG + Caption TXT |
| **GSCC Bulls vs Livermore Monks** (2026 Winter T20 WB-D3) | 2h 12m 720p wide tripod (`534, 559, 212, 76` scorebox), Ticker-Only Part 1 | 12/12 GSCC events on tape (all 7 wickets incl. diving run-out + all 5 Sharan C boundaries/sixes) | `103.7s` (`1m 43.7s`), `1080×1920 @ 30fps`, `27.9 MB`, **`-15.6 LUFS`** + `4:5` Cover JPG |
| **GSCC Tigers vs Afghan Atalan** (2026 Summer T20 D1 Final) | 3h 39m stream (`720p` scan proxy + **`1440p` HQ per-clip fetch**, `7.5 Mbps` VP9), full NCCA metadata | 21/21 official NCCA highlights matched (~94% OCR parse rate); 17 clips + `2.8s` Innings Break + `5.5s` Outcome Scorecard | `116.1s` (`1m 56.1s`), `1080×1920 @ 30fps`, `7.6 Mbps` (`108.5 MB`), **`-14.4 LUFS`** + `4:5` Cover JPG |

---

## Troubleshooting & FAQ

| Symptom / Scenario | Cause | Fix |
|---|---|---|
| **NCCA URL prints "Cloudflare challenge"** | `nccacricket.org` challenges direct Python HTTP clients. | Click **Export Excel** on the NCCA match page and pass `--ncca-excel <file.xlsx>`, pass a browser-saved `--ncca-file <file.html>`, or omit `--ncca` for automatic **Ticker-Only Mode**. |
| **Match split across 2+ YouTube streams** | Livestream restarted mid-match. | Pass `--youtube` multiple times in chronological order (`--youtube URL1 --youtube URL2`). Unrecorded balls are safely marked `missing_in_video`. |
| **YouTube download returns HTTP 403 or bot check** | Missing JS runtime or unlisted/rate-limited stream. | Verify `~/.deno/bin/deno` is installed (the CLI passes `--js-runtimes deno:... --remote-components ejs:github` automatically). For unlisted/throttled videos, add `--cookies-from-browser chrome` (or `safari`). |
| **Clip flagged `bulk_jump` and disabled** | Scorer fell behind and bulk-entered multiple overs at once. | Keep disabled, or inspect the approximate minute via `gscc-highlights filmstrips <dir> --clip ID --window START:END` and lock it with `tweak --trim`. |
| **Wicket clip shows celebration instead of the delivery** | CricClubs scorers often take 30–65s to tap Out → Type → Fielder → New Batter. | Run `gscc-highlights filmstrips <dir> --clip ID` (70s lookback default), spot the bowler run-up second, and apply `tweak --trim ID=START:END`. |
| **Want to update Outro result / POTM / Standouts on a Ticker-Only match** | Ticker-Only mode doesn't have NCCA's post-match award metadata. | Run `gscc-highlights tweak workspace/<slug> --result "GSCC Bulls won by 6 Wickets" --potm "Sharan CK" --performer "Sharan CK 77* (47)"` and re-run `render` (reuses all cached video clips!). |
| **Non-standard or moved score ticker** | Custom PRISM Live overlay geometry or colors. | Pass `--ticker-box X,Y,W,H` (pixel bounds of center scorebox) to `prepare`. |
| **Apple Vision throws `Code=-6662` inside an AI sandbox** | macOS Seatbelt sandbox blocks CoreVideo `IOSurface` IPC. | Run `prepare` in a normal Terminal or unsandboxed shell (`filmstrips`, `tweak`, `render`, and `pytest` run cleanly sandboxed). |
| **Want to swap background song after rendering** | Audio is mixed in a final fast mastering pass. | Run `gscc-highlights render workspace/<slug> --music /path/to/song.mp3` (or `--music none`). Reuses 100% of cached video clips (~2–3s!). |

---

## Directory Layout, Module Map & Engineering Invariants

```text
utils/social/highlight-reel/
├── README.md                  # This complete guide
├── pyproject.toml             # uv / Python 3.12 project & CLI entry point
├── uv.lock                    # Locked prebuilt wheel dependencies
├── config/club.yaml           # GSCC colors, squads, typography, loudness, motion & safe zones
├── assets/
│   ├── fonts/
│   │   └── Inter-Variable.woff2    # Bundled Inter Variable font (weights 400–900)
│   ├── logos/
│   │   ├── gscc_logo.png           # Official GSCC Club crest (512px)
│   │   ├── gscc_tigers.png         # GSCC Tigers crest (512px)
│   │   ├── gscc_bulls.png          # GSCC Bulls crest (512px)
│   │   ├── gscc_thundercats.png    # GSCC ThunderCats crest (512px)
│   │   └── gscc_bears.png          # GSCC Bears crest (512px)
│   └── music/README.txt            # Drop-in folder for custom tracks (default beat auto-generated)
├── hyperframes/
│   ├── templates/                  # Animated HTML/CSS/GSAP intro, break, outro, POTM & no-video recap cards
│   └── assets/                     # Bundled GSAP + Inter-Variable.woff2 for offline HyperFrames renders
├── src/gscc_highlights/       # Core pipeline modules (incl. recap.py Smart Face-Aware Photo Engine)
└── tests/                     # Automated pytest suite (53 tests)
```

### Module Map (`src/gscc_highlights/`)

- **`cli.py`**: Argument parser and subcommand orchestration (`prepare`, `filmstrips`, `tweak`, `reselect`, `framing`, `render`, `blitz`, `potm`, `recap`, `caption`, `consolidate`, `run`, `music`).
- **`recap.py`**: No-Video Matchday Recap engine — flexible batting (`50 (30) 4x4, 3x6`) & bowling (`4-1-30-4` / `4/30 (4 ov)`) stat parsers, NCCA top-performer extractor, Apple Vision face + hair-crown anatomy detector (`VNDetectFaceRectanglesRequest` + `VNGenerateForegroundInstanceMaskRequest`), 4-Step Smart Face-Aware Reframing (`fullbleed`, `blur-bg`, `cutout`, plus no-photo fallback), HyperFrames card-data builders & Pillow fallback renderers (`recap_player`, `recap_scorecard`), and recap Instagram caption writer.
- **`config.py`**: Root discovery, typed `ClubConfig` loader for `config/club.yaml`, safe `is_gscc_team()` matching (`GSB`/`GST`/`GSTC`/`GSBR`), and `squad_logo_path()` crest resolution.
- **`paths.py`**: Single-workspace / single-output path guards (`utils/social/workspace/` & `utils/social/output/`), stray-folder warnings, and `consolidate` migration helper.
- **`models.py`**: Dataclasses (`VideoPart`, `InningsSummary`, `BallEvent`, `HighlightCandidate`, `TickerReading`, `ClipSpec`, `MatchInfo`, `ProjectManifest`) and backward-compatible JSON serialization for `clips.json`.
- **`video_io.py`**: Prebuilt `static-ffmpeg` & `~/.deno/bin/deno` resolution, `yt-dlp` EJS flags, `?t=` offset parsing, and multi-part probing.
- **`ncca_parser.py`**: 5-tier NCCA parser (live URL + local Chrome `puppeteer-core`, saved HTML, Export Excel via `openpyxl`, structured JSON, graceful fallback).
- **`ticker_locator.py`**: OpenCV HSV red `OVERS` + dark-navy scorebox detection across 18 sampled frames (bottom 32% band), taking the median box with expanded wing regions.
- **`ticker_ocr.py`**: Keyframe-only 4s coarse scanner, single-threaded 8-crop Apple Vision `Fast` batching, `CRR × overs` slash-as-`1` disambiguation, temporal denoising, score-reset innings segmentation, gap-tolerant DP alignment (propagating Selection v2 metadata), and Ticker-Only Mode.
- **`selector.py`**: Selection v2 drama/fairness engine (`≤ 178s` normal / `≤ 240s` derby), dynamic broadcast badges (`BOWLED!`, `CAUGHT & BOWLED`, `STUMPED!`, `3RD/4TH WICKET!`, `HAT-TRICK!`, `ALL OUT!`, `BACK-TO-BACK 6!`), gentle trim-first when slightly over cap, uncapped bowler wickets, batting diminishing returns + teammate first-shot boost, `≥ 30%` innings / `≥ 25%` wicket floors, and shared `enforce_budget_on_clips()` used by `prepare`, `reselect`, and `renderer.py`.
- **`clip_refiner.py`**: 1fps ticker-flip refinement, `prev_ball_flip_sec`-bounded wicket lookbacks, and fused high-pass (`300–4500 Hz`) audio cheer + 2fps visual motion-burst delivery detection.
- **`filmstrip.py`**: `4×4` (16-frame) pitch-focused timestamped JPEG grids with `--window` micro-zoom support.
- **`preview.py`**: `preview_sheet.jpg` contact sheet generator (3-frame boundary / 5-frame wicket lookback, Selection v2 score/reason lines, and `cut_for_budget` footer).
- **`framing.py`**: Per-match motion-profile framing detector (`framing.json` + `framing_preview.jpg`) selecting the tallest safe video band (`608`–`800px`) and horizontal crop centre, plus shared `Layout` geometry.
- **`hf_cards.py`**: Zero-setup HyperFrames runtime manager (`/var/tmp/gscc-hyperframes-<uid>` with portable Node 22 + headless Chrome, telemetry disabled) rendering animated intro, innings break, and full-time cards with automatic Pillow fallback.
- **`captions.py`**: Auto-generates Instagram `<slug>_caption.txt` (result, scores, standouts, clean YouTube full-match link, hashtags) after every render or via `gscc-highlights caption`.
- **`overlays.py`**: `v6.1` `1080×1920` Pillow renderer using bundled `Inter Variable` + club/squad crests, `96px` full-screen `19.5:9` safe inset, pure unblended per-squad accents (Top Bar stripe/halo, 16:9 frame rim, floodlights, `7.5%` lower crest watermark, lower card rim, progress bar/playhead), solid gold/crimson chase pill, de-duplicated `60px` hero names, match-context footer, cricket-native `ALL OUT` / `batting_code` helpers, and static fallback Intro / Innings Break / Full-Time / POTM cards.
- **`audio.py`**: NumPy + `wave` `250s` 124 BPM royalty-free hype beat synthesizer, subtle `card_whoosh` transition SFX generator, `assets/music/` scanner, and music-first prompt.
- **`renderer.py`**: Two-tier caching (`hq_clips/` index-independent raw HQ slices + `rendered_clips/` SHA-256 `OVERLAY_SCHEMA_VERSION = "v6.1"` segments), direct-start `2.4s` HyperFrames animated cards (`intro`, `break`, `outro`, `potm`, `recap_player`, `recap_scorecard`) with 1:1 peak-brightness cover extraction & Pillow fallback, `render_recap_reel()` for no-video photo recaps, smart framing (`framing.py`), static squad-accented brand backdrop, `flags=lanczos` + luma micro-sharpening (`CRF 18` / `8M`), `0.8s` delayed cubic ease-out lower-card slide-in, `0.25s` card transitions & `0.18s` clip audio micro-fades, `h264_videotoolbox` with `libx264` fallback, unified Selection v2 budget enforcement (`≤ 178s` / `≤ 240s` derby), and two-stage `-14 LUFS` / `-1.5 dBTP` broadcast audio mastering with sidechain ducking & transition SFX.

### Critical Engineering Invariants (For Contributors & AI Agents)

1. **Scorecard Updates Lag 10–65s:** Always treat scorecard/ticker flips as rough timeframe markers and verify delivery timing via `filmstrips` + `tweak --trim` before final render.
2. **Keyframe-Only Decode & No `stderr` Pipe Deadlock:** Keep `-skip_frame nokey` (cuts 3.5 hr decode from ~10 min to ~45s on Intel i5) and `stderr=subprocess.DEVNULL` (prevents 64KB pipe buffer deadlocks).
3. **Single-Threaded Batched Apple Vision + Autorelease Pool:** Keep single-threaded 8-crop `Fast` batches (2× upscaled) inside `with objc.autorelease_pool():` (~280ms/crop, 91–94% accuracy). Concurrent threads deadlock CoreVideo/Metal on Intel macOS 15, and `Accurate` mode is ~15× slower without ANE.
4. **macOS Seatbelt Sandbox vs. Apple Vision IOSurface:** CoreVideo `CVPixelBufferCreate` returns `Code=-6662` inside sandboxed shells; `prepare` requires host IOSurface access while all downstream commands run cleanly sandboxed.
5. **CricClubs `/` Read as `1` & Dimmed Team Codes:** Preserve `CRR × overs` no-slash disambiguation (fixes `103/4` read as `10314`) and genuine score-reset innings detection (`runs ≤ 15, wickets ≤ 2` after substantial Innings 1) since CricClubs keeps both team codes visible across innings.
6. **Two-Tier HQ Cache & Complete SHA-256 Keys:** Keep raw downloaded `1440p`/`1080p` clips in `hq_clips/` keyed solely on `(source_video, quality, start_sec, dur)` (independent of `clip_idx` / `total_clips` / overlay copy) so dropping or reordering clips never re-downloads remote footage, while `rendered_clips/` caches final overlaid segments by full SHA-256 key.
7. **Zero Xcode CLT / Intel `x86_64` Wheel Safety:** Do not add `onnxruntime` or source-compiled packages to `pyproject.toml`; keep prebuilt `pyobjc-framework-Vision` (`universal2`), `static-ffmpeg`, and `opencv-python-headless`.
8. **Agent Skill Protocol:** Keep [`.agent/skills/gscc-highlights/SKILL.md`](../../../.agent/skills/gscc-highlights/SKILL.md) aligned with CLI behavior so AI-assisted runs always ask music first, scan locally, pinpoint via filmstrips, and render cached.

---

## Running Tests

```bash
cd utils/social/highlight-reel
~/.local/bin/uv run pytest -v
```


---

## v3 Framing, Intro & Card Options

| Option | Where | What it does |
|---|---|---|
| `render.framing_mode` | `config/club.yaml` / `render --framing auto\|full` | `auto` measures (locally, zero quota) where motion happens across the highlight clips **once per match**, picks the biggest video band (up to 800px) that still contains the action, and uses the **same crop window for every clip**. Cached in `workspace/<slug>/framing.json` with a `framing_preview.jpg` (gold box = visible area). Wide-action matches automatically stay on the full 16:9 frame. `full` always shows the whole frame. |
| `gscc-highlights framing <workspace/slug>` | CLI | Show the detected framing. `--reanalyze` re-detects; `--height 608\|680\|740\|800 --center 0..1` sets a manual override that auto-detection never overwrites. |
| `render.intro_backdrop` | `config/club.yaml` | `sharp` (default: crisp action frame behind the intro text) or `blurred` (moody legacy look). |

Other v3 behaviours: generic series labels such as bare `NCCA` are hidden; the intro shows a stakes chip (`WON BY…` on a GSCC win, a score line on other results, `CHASING N` on a partial stream); highlight cards show a big live score, the dismissed batter as the hero line on wickets, and a reel progress bar; the innings-break card shows chase maths (`N OFF 120 BALLS • RRR`) and GSCC's own bowlers/batters.


---

## v4–v6.1: HyperFrames Cards, Matchday Pack, No-Video Recap, Pure Squad Accents & Sponsorships

| Feature | Details |
|---|---|
| **Non-GSCC Neutral Branding, CricHeroes OCR & Single-Innings Partial Downloads (`v6.2`)** | Pass global `--neutral` (`config/neutral.yaml`) for clean midnight-slate & championship-gold branding with zero GSCC crests, handles, sponsor CTAs, or `#GSCC` tags (uses team monogram rings & `MATCH STANDOUTS`). `ticker_locator.py` & `ticker_ocr.py` auto-detect CricHeroes / generic bottom scorebars via local Apple Vision OCR and parse dash scores (`65-1`) and parenthesized overs (`(6.3)`). `prepare` supports `--player`, `--role batting\|bowling`, `--innings 1\|2` (auto-stopping OCR at the 2nd-innings reset), `--end-time`, and `--download-range 0-95m` (partial YouTube download via `--download-sections` with graceful `post_live` fallback, 12× concurrent fragments, and `source_trim_offset_sec` HQ timestamp alignment). `potm` adds `--role`, `--max-clips 0`, `--pill`, `--no-tighten`, and an automatic Strike Rate stat column. |
| **No-Video Matchday Recap (`recap`, `v6.1`)** | When no YouTube stream exists, `gscc-highlights recap` builds an animated `16–22s` `1080×1920` reel (`Slide 1: MVP` → `1 slide per Top Performer` → `Centered Scorecard & Sponsor CTA`) from player photos + NCCA/manual stats, using **4-Step Smart Face-Aware Reframing** across 3 configurable photo modes (`fullbleed` #1 default, `blur-bg` #2 DSLR bokeh, `cutout` #3 3D studio spotlight), high-legibility `38px` scorecard player names, `1:1` Cover JPG, Caption, and optional `--slides` Carousel JPGs. |
| **Matchday Pack: `blitz` & `potm --photo` (`v6`)** | Alongside the default Full Reel (`≤ 178s`), `gscc-highlights blitz <slug>` outputs a `~30s` Top-5 Explore Blitz reel, and `gscc-highlights potm <slug> --photo <path>` (or `render --pack --potm-photo <path>`) builds a Player of the Match spotlight reel featuring the player's photo + match stats on an animated HyperFrames `potm.html` hero card exported 1:1 as `<slug>_potm_<player>_cover.jpg`. |
| **Full-screen `19.5:9` safe inset + `540px` upper centering (`v6`)** | `safe_left_x: 96` insets all cards away from the `~80–96px` side crop on taller `19.5:9` full-screen phones. Upper headers/crests (`y < 960`) sit dead-center on `540px` (`x=96..984`), while lower cards/scoreboards (`x=96..908`) clear both the left bezel and Instagram's right-rail buttons. |
| **Pure Squad Sub-Brand Accents + Pride-in-Defeat + Sponsor Slots (`v6.1`)** | 80% GSCC Maroon/Gold + 20% pure unblended per-squad accents across Top Bar stripe/halo, 16:9 video frame rim, backdrop floodlights, `7.5%` lower crest watermark, lower card rim, and progress bar/playhead (`Tigers` `#F59E0B`, `Bulls` `#EF4444`, `ThunderCats` `#C084FC`, `Bears` `#4ADE80`); `"Pride in Defeat"` loss cards lead with GSCC's top standout above the honest scoreboard; `sponsor_cta` & `sponsors` (`platinum` / `gold`) configure sponsorship visibility in `club.yaml` with zero code edits. |
| **Animated cards via [HyperFrames](https://github.com/heygen-com/hyperframes)** | Starts directly on a snappy `2.4s` animated intro (smart opponent wrapping + high-contrast venue shadow), `2.8s` innings break, and `5.5s` full-time card rendered from HTML/CSS/GSAP templates in `hyperframes/templates/` and re-encoded with crisp `0.25s` card transitions. Content comes from shared helpers (`hf_cards.py` / `overlays.py`) with automatic Pillow fallback (`render.card_engine: hyperframes \| pillow`). |
| **1:1 Peak-Brightness Cover Export (`v5`)** | `<slug>_cover.jpg` (`1080×1920`, centered for Instagram's 4:5 profile grid) is extracted directly from the rendered HyperFrames intro at `intro_sec - 0.40s` (peak brightness before tail fade), guaranteeing a 1:1 visual match with the reel opening. |
| **Zero-setup runtime** | First run downloads a portable Node 22 (only if your Node is older) and headless Chrome into `/var/tmp/gscc-hyperframes-<uid>` (mode 700; HyperFrames refuses to run Chrome/FFmpeg from folders other users could write, e.g. a world-writable home dir). Telemetry is disabled. |
| **Intro backdrop & untouched clip feed** | Sharp action frame with the top `render.intro_crop_top` (default `0.76`) kept behind the intro so the baked-in CricClubs scoreboard is cropped out (`render.intro_backdrop: blurred` restores the moody look). Match clips preserve the full 16:9 feed cleanly over a static brand backdrop (no decorative stripes/chevrons). |
| **250s Hype Beat, Audio Micro-Fades & Transition SFX (`v5`)** | Built-in `default_hype_beat.wav` runs `250s` continuously (never restarts mid-reel); clips apply smooth `0.18s` audio fades across cuts; subtle synthesized `card_whoosh` SFX accents Innings Break & Full-Time cards (`audio.enable_sfx: true`, skipped under `--music none`). |
| **Two-tier HQ Clip Cache (`v5`)** | Raw `1440p`/`1080p` YouTube slices cache once in `hq_clips/` keyed independently of clip index/overlay text, so dropping or reordering clips never re-downloads remote video. |
| **Instagram caption** | `<slug>_caption.txt` is written next to every reel (result line, scores, standouts, full-match YouTube link, hashtags). `gscc-highlights caption <match>` regenerates it without re-rendering. When the stream stops midway, supply the NCCA scorecard (`--ncca-excel`, `--ncca-file`, `--ncca-json` or `--ncca`) so the result, final scores, Player of the Match and standouts come from NCCA. |
| **Selection v2 (`≤ 178s` / `≤ 240s` derby)** | Aligns all candidates before budgeting so missing/bulk-jump balls never waste slots; keeps 100% when everything fits; gently trims routine fours (`≥ 4.2s`) and sixes (`≥ 4.8s`) first when slightly over cap (`≤ 18s`); otherwise ranks by cricket drama (`wicket == six` at `80` base + set batters, broken partnerships, multi-wicket overs, hauls, back-to-back boundaries, death overs), protects must-keep anchors (centuries, boundary fifties, close-game/six winning shots, hat-tricks, all-out 10th wickets), enforces `≥ 30%` innings time and `≥ 25%` wickets floors, never caps bowler wickets, shares batting slots across teammates (`+10` first-clip boost for 2+ boundary batters; diminishing returns on batting boundaries only), and keeps cut clips in `clips.json` as `cut_for_budget` for instant `tweak --enable <id>` or `gscc-highlights reselect <match> --max-duration <sec>`. |


---

## One Workspace, One Output

All match data lives in **`utils/social/workspace/<match_slug>/`** and all reels/covers/captions in **`utils/social/output/`**; never anywhere else. Guards (`paths.py`):

- New match folders always resolve to the canonical workspace (bare slugs and paths that don't exist yet never create anything relative to the current directory).
- An explicit `--output` inside the repo but outside `utils/social/output/` is redirected there (paths outside the repo, e.g. temp dirs, are respected).
- Every CLI run warns if a stray `workspace/` or `output/` folder exists (repo root, `utils/`, `highlight-reel/`, current directory).
- `gscc-highlights consolidate` merges strays into the canonical folders: dry-run by default, `--apply` to move, never overwrites existing files. Existing stray folders keep working when addressed by explicit path, so in-flight sessions are not broken.
