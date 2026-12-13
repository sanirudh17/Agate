<div align="center">

<img src="assets/agate-icon-256.png" width="112" alt="Agate icon" />

# Agate

**A local-first Chromium browser agent, browser-automation MCP, and Windows computer-use skill — powered by your installed coding agents.**

Use the coding agents already on your machine (OpenCode, Antigravity, Claude Code, Codex, Pi, Grok) to read pages, summarize YouTube videos and open PDFs, fill forms, automate browser tabs, or drive Windows desktop apps — with zero external npm dependencies and no extra API subscriptions.

[![License: MIT](https://img.shields.io/badge/license-MIT-7c3aed.svg)](LICENSE)
[![Extension & MCP: Cross-Platform](https://img.shields.io/badge/extension%20%26%20MCP-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-7c3aed.svg)](#platform-support)
[![Computer-Use Skill: Windows](https://img.shields.io/badge/computer--use%20skill-Windows%2010%2F11-0078d6.svg)](#platform-support)
[![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22%20%C2%B7%20zero%20deps-2ea043.svg)](#requirements)

</div>

---

## Overview

Agate turns the coding agents you already pay for and run locally into a fast, private browser and desktop automation toolkit. Everything runs on your machine over localhost (`127.0.0.1`) with **zero runtime npm dependencies** — just Node.js 22+.

It ships as three focused pillars that work together or independently:

1. **Agate Browser Extension** — A native Chromium side-panel agent with live mid-run steering, dynamic per-model reasoning effort controls, YouTube transcript insights, open-PDF Q&A with Markdown table rendering, and file uploads.
2. **Agate Browser MCP** (`agate mcp`) — A **browser-automation MCP server** exposing 19 `browser_*` tools (strictly browser-only, zero OS desktop tools) so any MCP-capable coding agent can inspect, read, and automate your real Chromium browser.
3. **Agate Computer-Use Skill** (`agate os` + `skill/SKILL.md`) — A **Windows-tuned** desktop automation CLI and agent skill built on compiled C# Win32 UI Automation for driving native Windows & Electron applications cleanly without stealing focus.
4. **Optional Local Visual-Motor Model** (`agate model add dexter`) — An opt-in local **Dexter-1 0.8B** add-on (separate from core Agate and your coding-agent planner) that acts as first choice for pixel-level clicks, drags, sliders, and 0-DOM canvases across all three pillars with automatic GPU→CPU and DOM/UIA fallbacks.

> **Fastest way to get started:** run `npx github:sanirudh17/Agate install`, load the extension once, and start `agate bridge`. See [Quick Start](#quick-start).

---

## Contents

- [Platform Support](#platform-support)
- [Requirements](#requirements)
- [Quick Start](#quick-start)
- [Update and Uninstall](#update-and-uninstall)
- [What's New in 1.5](#whats-new-in-15)
- [Optional Local Model: Dexter-1 0.8B](#optional-local-model-dexter-1-08b)
- [What's New in 1.4](#whats-new-in-14)
- [Set Up with Your Coding Agent](#set-up-with-your-coding-agent)
- [Manual Setup (from a clone)](#manual-setup-from-a-clone)
- [Features](#features)
- [Supported Coding Agents](#supported-coding-agents)
- [CLI & MCP Reference](#cli--mcp-reference)
- [Project Structure](#project-structure)
- [Privacy & Security](#privacy--security)
- [Development & Testing](#development--testing)
- [License](#license)

---

## Platform Support

| Component | Platforms | What It Covers | Entry Point |
| --- | --- | --- | --- |
| **Agate Browser Extension** | **Windows, macOS, Linux** (Chrome, Edge, Brave, Arc, Vivaldi) | Side-panel chat & page automation, YouTube insights, open-PDF Q&A, file uploads, live steering | Load unpacked `extension/` + `agate bridge` |
| **Agate Browser MCP** | **Windows, macOS, Linux** | Browser-automation MCP server (19 `browser_*` tools, zero desktop tools). Drives the browser where the Agate extension is connected; a clean test browser only with `isolated: true` | `agate mcp` |
| **Agate Computer-Use Skill** | **Windows 10 / 11 only** | Compiled C# Win32 UI Automation walker (`UniversalUiaWalker` + `PostClickChromium` + `CacheRequest` batched snapshots, semantic `@dN` refs, batched clicks, `--snap`, `--query`, `--close`) | `agate os ... --allow-os-input` + `skill/SKILL.md` |
| **Optional Dexter-1 0.8B Add-on** | **Windows, macOS, Linux** | Opt-in local visual-motor model for sliders, Kanban drags, 0-DOM canvases, and pixel-level UI (auto CUDA → MPS → multi-core CPU fallback) | `agate model add dexter` |

---

## Requirements

- **[Node.js](https://nodejs.org/) 22 or newer.** Agate has no npm dependencies; Node is all it needs.
- **A Chromium browser** for the extension and the Browser MCP: Chrome, Edge, Brave, Arc or Vivaldi.
- **At least one coding agent installed and signed in**, for the side-panel agent's model: [OpenCode](https://opencode.ai) (has free models), Codex, Claude Code, Antigravity (`agy`), Pi or Grok. Agate uses that agent's own login; it needs no API key of its own. The Browser MCP and the computer-use skill need no model at all: your coding agent drives them.
- **Windows 10 or 11** only for the Windows computer-use skill. Everything else also runs on macOS and Linux.

## Quick Start

**1. Install** (one command, any platform):

```bash
npx github:sanirudh17/Agate install
```

This copies Agate to `~/.agate/app`, adds the `agate` command to the folder where npm keeps global commands (already on your `PATH`), installs the skill for the coding agents it finds (`~/.agents`, `~/.claude`, `~/.codex`), and registers the Agate MCP server with Claude Code, Codex, OpenCode and Gemini CLI. Anything you already have is left alone: an existing `agate` MCP entry, or an `agate` command it did not make (for example from `npm link`).

Options: `--no-mcp` (don't register the MCP server), `--no-skill` (don't install the skill), `--force` (replace an `agate` command the installer did not make).

**2. Load the browser extension** (once):

1. Open `edge://extensions` or `chrome://extensions` (or `brave://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose `~/.agate/app/extension`. The installer prints the full path, for example `C:\Users\you\.agate\app\extension`.

**3. Start the bridge** and leave it running while you use Agate:

```bash
agate bridge
```

The bridge listens only on `http://127.0.0.1:49200` and finds the coding agents on your `PATH`. It starts your default model in the background so the first task is quick, and closes any model left idle for 15 minutes (it starts again on the next request).

**4. Use it:**

- **Side-panel agent:** click the Agate toolbar icon (or press `Alt+Shift+A`), pick a provider, model and reasoning effort, and type a task such as *"Find a hotel in Ohio for Dec 20–23 for 3 adults in 2 rooms"*. Press **Stop** at any time.
- **Browser MCP:** ask your coding agent to use the `agate` MCP tools (`browser_open`, `browser_read`, `browser_click`, and so on). The extension must be loaded and the bridge running.
- **Windows computer use:** ask your coding agent to use the `agate` skill, for example *"open Calculator with agate and compute 12 × 7"*.

## Update and Uninstall

| Command | What it does |
|---|---|
| `agate update` | Checks **both** npm and GitHub `main`, installs whichever has the newer version into `~/.agate/app`, refreshes all installed `SKILL.md` copies & shims, and reloads the extension if the bridge is running. `agate update --check` only reports whether an update is available. |
| `agate uninstall` | Removes exactly what `install` added: the app, the `agate` command, the skill and the MCP entries. Your notes and settings in `~/.agate` stay (`--purge` removes them too). Remove the extension yourself in `edge://extensions`. |
| `agate version` (`--version`, `-v`) | Shows the exact running & installed version. |

## What's New in 1.6

See [CHANGELOG.md](CHANGELOG.md) for the complete history.

- **−53.8% Workflow Tokens & −50% Round-Trips:** Added inline compact `snapshot: true` on `browser_click` (single-trip Relay observation with zero duplicate DOM scan) and `browser_batch` (with inline `navigate` steps and `skipObserve` when `read: true`), stripped `[cursor=pointer]` / zero-width noise, omitted redundant `Page text:` dumps on interactive-heavy pages (**−34.1% tokens** on 140-item pages), filtered diagnostics to warnings/errors and HTTP `>=400`, and shrank the 19-tool MCP schema footprint to **7,642 chars**.
- **Hard-Deny `SurfacePolicy` & Live Protected-Overlay Guard:** Blocks browser-internal URLs (`chrome://`, `edge://`, `brave://`, `devtools://`, `about:*` except `about:blank`, `view-source:`, `*-extension://`) across MCP, CDP, and the MV3 extension, and hard-denies password managers, keychains, lock screens, and UAC prompts (`1Password`, `Bitwarden`, `KeePassXC`, `consent.exe`, `CredentialUIBroker`, `LockApp`, `Windows Security`) with a sub-millisecond live foreground overlay check (`Test-ProtectedForegroundOverlay`) before every mutating OS step.
- **3-Layer CDP Ref Resilience & Open Shadow DOM Piercing:** `CdpDriver.observe()` pierces open `shadowRoot` trees (`1.63 ms` shadow click) and tracks per-document `docToken`; `resolveElement` cascades through (1) live `window.__agentEls`, (2) automatic deep Shadow DOM `[data-agent-id]` recovery (`1.42 ms`), and (3) isolated-world CDP `DOM.resolveNode(backendNodeId)` (`14.35 ms`) — staying pinned to the exact target node even after decoy sibling inserts and script wipes.
- **Zero-Extension Local Chromium + Dia & Arc Support:** Added Dia and Arc executable resolution (Windows & macOS), non-focus-stealing `background: true` local Chromium launches, and `AGATE_ZERO_EXT=1` (alongside `isolated: true`) while preserving strict `RELAY_DOWN` reporting for logged-in extension sessions.
- **Idempotent `batchId` & Monotonic `generation` Counters:** Deduplicates retried `browser_batch` and `os.batch` calls (`0.011 ms` replay with `replayedFromBatchId: true`), tracks monotonic `generation` on snapshots/batches, and reports exact `completedCount` + 0-based `failedIndex` on partial failures.
- **Faster CDP Execution:** Warm CDP single click at **`0.89 ms`** median; 5-step form batch dropped `8.40 ms` → **`5.90 ms`** (**−29.8%**).

## What's New in 1.5

See [CHANGELOG.md](CHANGELOG.md) for the complete history.

**Major Speed Overhaul across All 3 Pillars (vs 1.4.1)**

- **Browser MCP & Agent Browser:** Eliminated redundant post-action observations and DOM reflow thrashing — warm DOM click dropped from `33.5 ms` → **`1.6 ms`** (`20.9×` faster), and 5-step form batch dropped from `112.5 ms` → **`8.4 ms`** (`13.4×` faster).
- **Windows Computer-Use & Electron Apps:** Moved the hot UIA `CacheRequest` BFS walker and JSON serializer into a compiled native C# DLL (`UniversalUiaWalker` + `UniversalFastJson`, built automatically via Windows' built-in `.NET` compiler with PowerShell fallback), and bypassed Windows `UIAutomationCore`'s `2,025 ms` Chromium/Electron `Invoke()`/`Toggle()` stall via background `PostClickChromium`. Warm 80-control Electron UIA snapshots dropped from `1,740 ms` → **`115–152 ms`** (`11.4×` faster), and 2 sequential Electron desktop clicks dropped from `4,206 ms` → **`174 ms`** (`24.2×` faster; `112 ms` in `os.batch`).
- **Zero Cold-Launch Stall:** Bridge, session daemon, and persistent MCP pre-warm optional Dexter-1 silently in the background; clicks arriving before weight load completes execute immediately via DOM/UIA (`~46 ms`) instead of waiting 35s.

**Optional Local Visual-Motor Model (`Dexter-1 0.8B`)**

- **Opt-in `agate model` CLI:** `agate model list`, `agate model add dexter`, `agate model status`, `agate model test`, `agate model remove dexter` (or `agate install --with-dexter`), cleanly isolated from core Agate and your coding-agent planner.
- **Dexter-First Priority with Universal Fallback:** When installed, Dexter-1 0.8B runs directly in-process on the native `1024×768` vision grid with TF32 (`~0.36 s` single-pass clicks, `~1.42 s` slider drags, `~2.53 s` Kanban drags on RTX 4050) across Browser MCP (strictly in-tab, zero OS touch), Agent Browser (`agate visual-act`), and Computer-Use (`agate os visual`). Multiple Agate processes share one warm GPU VRAM copy over loopback `127.0.0.1:8767`.
- **Cross-System GPU → Multi-Core CPU & Mirror Resilience:** Automatically selects `CUDA (≥ 2 GB free VRAM) → Apple MPS → multi-core CPU` (`~3.8×` faster CPU clicks at `~9.2 s`), and downloads model weights with a 12-stream parallel downloader supporting `HF_ENDPOINT` mirrors and Range-stripping proxies.

**Browser Accuracy & OpenCode Parity**

- **Cross-Origin OOPIF Frames (`@fNeM`):** Walks and clicks controls inside cross-origin embedded iframes directly.
- **Stable Monotonic Refs & `STALE_REF` Auto-Rebind:** Refs stay stable across DOM insertions and auto-rebind when React/Vue rebuilds a button (`~12 ms` self-heal), with row/dialog context disambiguation and top-5 closest-control hints.
- **Smart Secret Masking, Diagnostics & Waits:** Masks CSS `-webkit-text-security`, OTP, API-key, and revealed-password inputs; captures console/network errors in CDP; adds `textGone` and `hidden` waits; adds Page Verdicts (`bot_check`, `2fa`, `sign_in`, `canvas_only`) and a privacy-safe per-origin Site Atlas (`agate atlas`).

## Optional Local Model: Dexter-1 0.8B

Core Agate requires **zero GPU and zero model downloads**. If you want pixel-level mouse control for custom `<canvas>` widgets, sliders, Kanban boards, and 0-DOM UIs, install the optional [SteelmanLabs/Dexter-1-0.8B](https://huggingface.co/SteelmanLabs/Dexter-1-0.8B) add-on:

```bash
agate model list             # Check optional local models (separate from your planner LLM)
agate model add dexter       # Fast 12-stream parallel install (~9 GB download; supports --cpu & HF_ENDPOINT)
agate model status dexter    # Show installed accelerator & readiness
agate model test dexter      # Verify live inference
agate model remove dexter    # Remove optional model while keeping core Agate intact
```

## What's New in 1.4

**More accurate side-panel agent**

- The model now sees the page's full text (about 4,000 characters, plus image text, dates and joined table rows) instead of a 1,200-character excerpt, and it is told today's date.
- Controls it used to miss are now found and named: icon-only buttons such as Booking's guest and room counters, calendar month arrows, and the main **Search** or **Done** button on crowded pages.
- On Booking, arXiv and Google Flights it can run the whole search with one URL instead of filling the form field by field.
- It stops repeating a step that keeps failing, gets a nudge to change approach when it only searches and scrolls on one page, and is sent back once when its answer gives up on part of the task.
- Answers to "find a hotel / flight / product" tasks must name one, with its details.
- On an unseen set of 30 WebVoyager tasks, GPT-6 Luna at low reasoning effort completed 27 (up from 15). The 3 misses were outside Agate's control: two Amazon bot checks and one page section that no longer exists.

**More reliable**

- Codex replies that end with an empty message are read correctly (no more "gave no reply"), and a malformed reply is asked again once.
- A frozen or reloaded tab is recovered instead of ending the run.
- Windows computer use: when a control isn't found, the error lists what the app does show, so the agent sees at once that, say, Calculator is in Date mode and switches it (1.4.1).

**Lighter on your PC**

- A model process is ended together with everything it started. On Windows, closing one used to leave OpenCode or Codex running in the background.
- A model left idle for 15 minutes is closed, which frees several hundred MB, and starts again on the next request.
- **Stop** now ends a running Codex or Claude Code turn at once instead of letting it finish.
- Waiting for text on a busy page checks it at most every 100 ms.

**Safer model sandbox**

- Every model runs in its own empty folder (`%TEMP%/agate-brain`) with its own tools turned off. It only decides the next browser step and cannot write files, run code or call your MCP servers.

**Install**

- New `agate install`, `agate update`, `agate uninstall` and `agate version` commands, usable straight from `npx`.

## Set Up with Your Coding Agent

Copy and paste this prompt into your coding agent (**Claude Code**, **OpenCode**, **Codex**, **Antigravity**, **Cursor**, etc.) to install and configure Agate for you:

```text
Set up Agate from https://github.com/sanirudh17/Agate on this machine:

1. Check that Node.js 22+ is installed.
2. Run `npx github:sanirudh17/Agate install` and show me its output. It installs Agate to ~/.agate/app, adds the `agate` command, installs the skill and registers the `agate` MCP server with the coding agents it finds.
3. If my coding agent was not among those it registered, add an MCP server named `agate` with command `agate` and args `["mcp"]` to my agent's MCP config.
4. Give me the exact path of the `extension` folder the installer printed, so I can load it unpacked in my browser (edge://extensions or chrome://extensions -> Developer mode -> Load unpacked).
5. Tell me to start the bridge with `agate bridge` and keep it running while I use Agate.
```

---

## Manual Setup (from a clone)

Use this if you want to work on Agate itself, or prefer not to use `npx`.

### Prerequisites

The same as in [Requirements](#requirements).

### 1. Clone and link the CLI

```bash
git clone https://github.com/sanirudh17/Agate.git
cd Agate
npm link
```

*(No `npm install` needed — Agate has zero runtime dependencies. If you prefer not to link globally, replace `agate` with `node src/cli.js` in the commands below.)*

### 2. Start the local bridge

```bash
agate bridge
```

On Windows, you can also double-click `start-bridge.cmd` in the repository root.

The bridge listens strictly on `http://127.0.0.1:49200` and auto-detects installed local agents (`opencode`, `agy`, `claude`, `codex`, `pi`, `grok`).

### 3. Load the Browser Extension (Windows, macOS, Linux)

1. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder inside your `Agate` clone.
4. Click the **Agate** toolbar icon (or press `Alt+Shift+A`) to open the side panel.

### 4. Connect Agate Browser MCP to your coding agent (Windows, macOS, Linux)

Add Agate to your MCP client configuration (Claude Code, OpenCode, Codex, Antigravity, Cursor, Windsurf, etc.):

```json
{
  "mcpServers": {
    "agate": {
      "command": "agate",
      "args": ["mcp"]
    }
  }
}
```

Or using an explicit path without `npm link`:

```json
{
  "mcpServers": {
    "agate": {
      "command": "node",
      "args": ["/absolute/path/to/Agate/src/cli.js", "mcp"]
    }
  }
}
```

For Claude Code CLI:

```bash
claude mcp add --scope user agate -- agate mcp
```

### 5. Install the Windows Computer-Use Skill *(Windows only)*

Copy `skill/SKILL.md` into your coding agent's skills directory:

```powershell
# Example for Claude Code / OpenCode / Antigravity
New-Item -ItemType Directory -Force "$HOME\.claude\skills\agate", "$HOME\.agents\skills\agate" | Out-Null
Copy-Item .\skill\SKILL.md "$HOME\.claude\skills\agate\SKILL.md"
Copy-Item .\skill\SKILL.md "$HOME\.agents\skills\agate\SKILL.md"
```

You can also print the skill instructions anytime with `agate skill`.

---

## Features

**Browser Extension (Cross-Platform)**

- **Auto-detected local agents & dynamic reasoning effort.** Queries live ACP `configOptions` via `POST /model/config` so the effort slider adapts automatically to each model — 2 stops (`None · High`) on 2-level models, 5 stops (`Low · Medium · High · XHigh · Max`) on 5-level models, or `Default` on fixed-reasoning models.
- **Live steering, queuing, and instant takeover.** Press `Enter` mid-run to steer the agent immediately, `Ctrl+Enter` to queue a follow-up prompt, or `Esc` / **Pause** / **Stop** inside the tab overlay pill to take control back instantly.
- **Fast deterministic reflexes & guards.** Zero-millisecond search and single-click reflexes, premature-done guard, and lazy-hydration input protection for modern SPAs (React, Vue, Wikipedia Vector 2022).
- **YouTube video insights (no API key).** Ask about an open YouTube tab or paste any YouTube URL from any tab to extract timestamped transcripts and chapter breakdowns automatically.
- **Open-PDF Q&A with Markdown tables.** Reads local `file:///` PDFs, public `https://` PDFs, and authenticated browser-session PDFs page-by-page (`[Page N]`), rendering structured tables cleanly in the side panel.
- **File & image attachments.** Attach `.md`, `.txt`, `.pdf`, `.docx`, `.csv`, or images into chat context and upload them directly to `<input type="file">` fields without triggering OS file pickers.
- **Obsidian & Paper themes.** Self-hosted Geist typography, soft amethyst edge glow, single GPU-composited cursor, and one-click prompt copy.
- **Visuals only where you're looking.** The glow, cursor and status pill appear only on the page or window Agate is acting on while it is in front of you (the page, Agate's side panel beside it, or the target app on the desktop). Work in Agate's background window shows nothing, and its screenshots stay clean. Parallel agents each get their own amethyst cursor and take turns on the real mouse and keyboard.

**Browser-Automation MCP Server (Cross-Platform)**

- **19 dedicated `browser_*` tools, zero desktop side effects.** Includes `browser_tabs`, `browser_open`, `browser_navigate`, `browser_snapshot`, `browser_read`, `browser_read_batch`, `browser_find`, `browser_click`, `browser_type`, `browser_select`, `browser_upload`, `browser_press`, `browser_scroll`, `browser_wait`, `browser_batch`, `browser_screenshot`, `browser_click_at`, `browser_switch_tab`, and `browser_close_tab`.
- **Agate works in its own browser window.** Pages open in a separate Agate window that starts minimized, so nothing ever covers your screen and your window, tabs and keyboard focus are never touched. Reading, clicking and typing all work there; a screenshot restores it for a moment underneath your apps, without focus, and minimizes it again. Pass `show: true` to `browser_open` (or `agate ext open <url> --show`) to open in your own window instead. If the browser is closed, Agate starts it minimized.
- **Desktop apps stay behind you too.** Apps Agate opens start minimized and inactive. While a background command runs, a foreground hook sends back any app that activates itself (UWP apps such as Calculator do on every button press) within a few milliseconds, and the overlay never draws over the window you're using.
- **You stay in charge.** Agate never sends a real click or keystroke while you're using the mouse or keyboard (it waits, then reports `USER_ACTIVE`), and it steps aside the moment you click elsewhere. Press **Ctrl+Alt+Esc**, the pill's Stop button, or run `agate os stop` to halt every agent at once. The browser pill and the desktop pill keep just Stop; pause and guidance live in the side panel.
- **Your real browser, never a silent substitute.** Routes through the browser where the Agate extension is connected (pass `browser` only to insist on Edge/Brave/Opera/Vivaldi/Chrome). If the browser is closed, Agate starts it itself, minimized and without taking focus; if the extension still does not connect you get a clear `RELAY_DOWN` error; a clean, logged-out Chrome is used only when you pass `isolated: true`.
- **Safe with dialogs and page loads.** JS `alert`/`confirm`/`prompt` opened by the agent are answered (confirm is dismissed unless `dialog: "accept"`) and reported; a page frozen by a native dialog is recovered; `browser_batch` keeps going after a step navigates to a new page.
- **Parallel multi-tab reading & compact diffs.** `browser_read_batch` reads up to 8 tabs or URLs in parallel in one call; repeat snapshots emit compact incremental diffs wrapped in cryptographic prompt-injection fences.
- **Built-in YouTube & file-upload support.** `browser_read` automatically enriches YouTube pages with transcripts and chapters, and `browser_upload` attaches local files directly to hidden or visible file inputs.

**Windows Computer-Use Skill (Windows Only)**

- **Native Win32 UI Automation engine.** Persistent PowerShell + C# UIA worker using `CacheRequest` batched snapshots so dense Windows apps return semantic `@dN` refs in a single fast round-trip.
- **Minimal-turn 1-shot workflows.** Chain launch, snapshot, batched clicks, targeted control readback, and teardown in two commands:
  ```powershell
  agate os launch calc --snap --session s1 --allow-os-input
  agate os click d33 d32 d30 d26 d31 d35 d29 --query Display --close --session s1 --allow-os-input
  ```
- **Process-aware window targeting.** Matches windows by process and title without colliding with terminal tabs, recovers cleanly from `STALE_REF`, and supports virtualized list scraping (`os scroll-collect`), deterministic UI waits (`os wait`), clipboard-safe pasting (`os paste`), and window screenshots (`os screenshot`).

---

## Supported Coding Agents

Agate automatically detects local CLIs on your `PATH` and exposes them in the extension's provider picker:

| Agent | Detection / Protocol | Notes |
| --- | --- | --- |
| **OpenCode** | ACP (`opencode acp`) | Full model discovery + dynamic per-model reasoning effort |
| **Antigravity** | ACP (`agy`) | Full model discovery + session streaming |
| **Claude Code** | CLI / ACP (`claude`) | Uses your existing local Claude Code login |
| **Codex** | CLI / ACP (`codex`) | Uses your existing local Codex login |
| **Pi** | CLI (`pi`) | Lightweight local coding agent |
| **Grok** | CLI (`grok`) | Local Grok CLI integration |

Each agent runs in Agate's sandbox folder with its own tools turned off (files, shell, web search, your MCP servers), so the model only decides the next browser step. For Codex that means `--ignore-user-config` and a read-only sandbox; your `~/.codex` settings are not used for these runs.

---

## CLI & MCP Reference

```bash
# Local bridge & Browser MCP server (Windows, macOS, Linux)
agate bridge [--port 49200] [--model opencode/deepseek-v4.1-flash-free]
agate mcp [--bridge-url http://127.0.0.1:49200]
agate read-doc ./document.pdf
agate skill

# Live Extension Relay CLI (Windows, macOS, Linux)
agate ext tabs [--browser chrome]
agate ext open https://example.com
agate ext snap
agate ext read

# Windows Desktop Computer-Use CLI (Windows only; requires --allow-os-input)
agate os launch calc --snap --session s1 --allow-os-input
agate os snapshot --app "Notepad" --session s1 --allow-os-input
agate os click d12 --query "Result" --close --session s1 --allow-os-input
agate close --session s1
```

---

## Project Structure

```text
Agate/
├── assets/               # App icons
├── extension/            # Cross-platform Chromium MV3 side-panel extension
│   ├── manifest.json     # Extension manifest (MV3)
│   ├── background.js     # Service worker, bridge relay, PDF & YouTube Q&A routing
│   ├── content.js        # DOM perception, SPA rebind, takeover overlay, file upload
│   ├── sidepanel.*       # Side-panel UI, Markdown tables, dynamic effort slider
│   └── icons/            # Toolbar icons and agent provider marks
├── skill/
│   └── SKILL.md          # Windows-tuned computer-use skill for coding agents
├── src/
│   ├── cli.js            # `agate` CLI entry point
│   ├── brains/           # ACP, CLI-agent, Anthropic, Gemini, and mock brains
│   ├── browser/          # CDP driver, incremental diffs, reflexes, readback
│   ├── core/             # Engine, documents/PDF reader, YouTube transcripts, security fences
│   ├── daemon/           # Local bridge (`127.0.0.1:49200`) & per-session daemons
│   ├── install/          # `agate install / update / uninstall / version` (works from npx)
│   ├── mcp/              # Browser-only MCP server (`agate mcp`, 19 browser_* tools)
│   ├── motor/            # Optional local Dexter-1 0.8B direct in-process visual-motor runner
│   └── os/               # Compiled C# + PowerShell Windows UI Automation worker (Windows only)
└── test/                 # Node built-in test runner suite (`npm test`)
```

---

## Privacy & Security

- **Localhost-only bindings.** The bridge (`127.0.0.1:49200`) and session daemons bind strictly to loopback and refuse external network connections; session daemons authenticate requests with a per-session random bearer token.
- **No telemetry, no accounts, no cloud relay.** Prompts and page context go directly from your machine to whichever local coding agent you chose.
- **Explicit OS input opt-in.** Desktop `agate os` commands are refused (`PermissionError`) unless `--allow-os-input` is explicitly passed.
- **Sensitive field & handoff protection.** Password and payment inputs are masked during observation and blocked from automated typing; Cloudflare, CAPTCHA, and 2FA gates pause automatically for human handoff.
- **Prompt-injection isolation.** Untrusted page, PDF, and transcript content is wrapped in rotating cryptographic nonce fences (`<agate_page_data nonce="...">`).
- **Sandboxed models.** The side panel's model runs in an empty folder of its own with its own tools turned off, so a page that tries to steer it cannot make it write files, run code or use your MCP servers.
- **Irreversible steps need your say.** The agent stops before paying, placing an order, sending, deleting or publishing unless your task explicitly asks for that step.

---

## Development & Testing

```bash
# Run the full unit and integration test suite
npm test

# Run the real-Chrome smoke suite
npm run smoke
```

---

## License

MIT — see [LICENSE](LICENSE).
