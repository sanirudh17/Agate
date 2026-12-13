# Changelog

All notable changes to **Agate** (`@sanirudh17/agate`) are documented in this file.

## [1.5.0] — 2026-12-13

### Added
- **Optional Local Visual-Motor Model (`Dexter-1 0.8B`):**
  - New `agate model list | add dexter | status | test | remove dexter` CLI and `agate install --with-dexter`, cleanly separated from core Agate and your coding-agent planner.
  - Direct in-process `ModelRunner` ([src/motor/dexter-image-worker.py](src/motor/dexter-image-worker.py)) running on Dexter's native `1024×768` vision grid with TF32 (`allow_tf32 = True`), center-screen cursor start, `ObservationHistory`, drag-settle early stop, and a shared loopback HTTP VRAM daemon (`127.0.0.1:8767`) so `agate mcp`, `agate bridge`, and `agate os` share one GPU copy.
  - **Dexter-First Priority** across Browser MCP (`browser_click`, `browser_click_at` — strictly in-tab, zero OS touch), Agent Browser (`agate visual-act`, `page.visualAct`), and Windows Computer-Use (`agate os visual`, `os.clickRef`) with automatic fallback to DOM/UIA when not installed or on failure.
  - Automatic cross-system **CUDA (≥ 2 GB free VRAM) → Apple MPS → multi-core CPU** fallback (`torch.set_num_threads` multi-core override, ~3.8× faster CPU inference at ~9.2s/click).
  - 12-stream parallel Hugging Face downloader (`downloadHfModelFast`) supporting `HF_ENDPOINT` mirrors and corporate proxies that strip HTTP Range requests.
- **Cross-Origin OOPIF Frames & OpenCode Browser Parity:**
  - Cross-origin iframe observation and interaction via `@fNeM` frame refs.
  - Stable monotonic element refs across DOM mutations, automatic `STALE_REF` rebinding (`~12 ms`), row/dialog context disambiguation, ARIA state flags, smart secret masking (CSS text-security, OTP, API-key, revealed password), CDP console/network diagnostics, and `textGone`/`hidden` waits.
  - Page Verdicts (`bot_check`, `2fa`, `sign_in`, `rate_limited`, `error_page`, `canvas_only`, `ok`) with clean `forHuman` handoff UX, plus privacy-safe per-origin Site Atlas (`agate atlas`).
- **Version & Update Improvements:**
  - `agate --version`, `agate -v`, `agate version`, `agate --help`, MCP `initialize` `serverInfo.version`, and bridge `GET /health` all dynamically read from `package.json`.
  - `agate update` now compares both npm and GitHub `main`, installing whichever has the newer version and refreshing all installed skills (`SKILL.md`) and shims.

### Performance
- **Browser MCP / CDP:** Warm single click `33.5 ms` → **`1.6 ms`** (`20.9×` faster); 5-step form batch `112.5 ms` → **`8.4 ms`** (`13.4×` faster).
- **Windows Computer-Use / Electron UIA:** Added compiled C# `UniversalUiaWalker` + `UniversalFastJson` + background `PostClickChromium` (`universal-cua-native-v79.dll`, compiled once via built-in `.NET` compiler with PowerShell fallback). Warm 80-control Electron UIA snapshots dropped from `1,740 ms` → **`115–152 ms`** (`11.4×` faster), and 2 sequential Electron clicks dropped from `4,206 ms` → **`174 ms`** (`24.2×` faster; `112 ms` in `os.batch`).
- **Dexter-1 0.8B (RTX 4050 GPU):** First-launch cold stall eliminated (`35,000 ms` → **`46 ms`** via background pre-warm + zero-wait DOM/UIA fallback); 0-DOM canvas modal clicks `1.18 s + 1.20 s` → **`0.36 s + 0.37 s`** (`0.91 s` combined); Canvas slider drag `1.94 s` → **`1.42 s`**; Kanban drag `3.63 s` → **`2.53 s` infer / `2.74 s` total**.

## [1.4.1] — 2026-12-08

### Fixed
- Windows computer-use `NOT_FOUND` errors now report what controls the app currently shows (e.g., Calculator in Date Calculation mode), allowing the agent to switch modes in a single step.

## [1.4.0] — 2026-12-07

### Added
- One-command `agate install`, `agate update`, `agate uninstall`, and `agate version` CLI usable directly via `npx`.
- Sandboxed brain execution (`%TEMP%/agate-brain`) with model tools disabled and automatic idle-brain teardown (15 min) + full process-tree cleanup (`killTree`).
- Major WebVoyager accuracy upgrades (4k-char page reading, icon-only controls, site search URL shortcuts, loop breaker, and incomplete-answer verification).
