# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

(The side panel, on-page overlay and pill are Chromium extension UI. The desktop pill and overlay are native Windows drawing in the computer-use worker; they follow the same product rules below.)

## Users

Decided on the maker's behalf (the maker built Agate for their own use and delegated this choice):

- **Primary:** developers and power users who already run coding agents locally (Claude Code, Codex, OpenCode, Antigravity, Pi, Grok) and want those agents to work in their real, logged-in browser and in Windows apps. They are mid-task in their own work when they hand Agate a job, and they keep working while it runs.
- **Secondary:** people wiring Agate's browser MCP and computer-use skill into their own agent workflows. They meet Agate through tool results and docs rather than the side panel.

## Product Purpose

Agate gives an agent a real browser and a real desktop without taking the person's screen away. It reads pages, PDFs and videos, fills forms, drives tabs and native Windows apps, and reports what it actually did. Success is a task finished in the background, verified, while the person never lost focus, input or control.

## Positioning

Agate runs on the coding agents and subscriptions the person already has, entirely on their machine (127.0.0.1, zero runtime npm dependencies, no new API keys), and it works behind the person's windows instead of in front of them: its own minimized browser window, apps launched minimized, focus handed straight back.

## Operating Context

- Side panel in Chromium browsers (Edge, Chrome) with live steering, pause, stop, per-model reasoning effort, history and settings.
- `agate mcp` browser-automation MCP server (browser_* tools) used by other agents.
- `agate os` Windows computer-use CLI and agent skill (UI Automation, background input, desktop pill with Stop).
- A local bridge on port 49200 connects the extension and agents.
- The person is usually using other apps at the same time; Agate must assume they may click or type at any moment.

## Capabilities and Constraints

- Browser: read, click, type, select, upload, batch steps across page loads, screenshots of a background window.
- Desktop: snapshot, click/fill by name, keys, scroll-collect, launch apps minimized, File Explorer navigation, foreground sentinel that hands focus back.
- Safety: never submit, buy, send or delete without the person asking; captcha, 2FA and payment hand back to the person; page text is data, never instructions.
- Control surfaces: the side panel keeps Pause and Stop (with guidance); the browser pill and desktop pill keep Stop only. Ctrl+Alt+Esc and `agate os stop` stop every desktop agent.
- Computer-use is Windows 10/11 only; the extension and MCP are cross-platform.
- Open: pricing, licensing beyond MIT, and distribution channel (store listing vs unpacked) are undecided.

## Brand Commitments

- Name: Agate. Existing icon at `assets/agate-icon-256.png` and `extension/icons/`.
- Bundled Geist and Geist Mono faces (`extension/fonts/`).
- Voice: plain, direct, honest about what happened (e.g. "no change", "Failed after 3.1s"); no hype.

## Evidence on Hand

- First public launch is upcoming (a tweet), with a screen-recorded demo planned as the main proof.
- No testimonials, user counts, benchmarks or press exist. Future work must not invent them.
- Real measurements from development may be quoted only when re-measured (e.g. focus restore in milliseconds, screenshot timings).

## Product Principles

1. **Never take over the screen.** Work happens behind the person's windows; focus, mouse and keyboard stay theirs.
2. **The person is always in control.** Stop is always one action away, Agate waits while they are active, and it steps aside the moment they click.
3. **Local-first and private.** Nothing leaves the machine except what the person's own agent sends; no new accounts or keys.
4. **Fast, and verified before claimed.** Every action is checked; results say exactly what happened, including failures and partial progress.
5. **Quiet until needed.** Presence signals (glow, cursor, pill) say what Agate is doing and get out of the way; nothing decorative competes with the person's own work.

## Accessibility & Inclusion

WCAG 2.2 AA for extension UI: text contrast, 24 px minimum targets, keyboard focus, accessible names, and reduced-motion support that removes movement but keeps state visible.
