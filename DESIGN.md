---
name: Agate
description: Local-first browser and desktop agent that works quietly behind your windows.
colors:
  obsidian-canvas: "#0b0b0e"
  obsidian-window: "#0e0e11"
  obsidian-surface: "#141418"
  obsidian-raised: "#1a1a20"
  obsidian-hover: "#212128"
  ink: "#ededef"
  ink-secondary: "rgba(237, 237, 239, 0.68)"
  ink-muted: "rgba(237, 237, 239, 0.52)"
  hairline: "rgba(255, 255, 255, 0.085)"
  hairline-strong: "rgba(255, 255, 255, 0.16)"
  smoked-amethyst: "#9277b0"
  amethyst-light: "#b9a3d2"
  amethyst-deep: "#6b538a"
  amethyst-wash: "rgba(146, 119, 176, 0.16)"
  bone-primary: "#ececee"
  bone-primary-ink: "#0b0b0d"
  success: "#34d399"
  warning: "#d49b6a"
  danger: "#f06e75"
  paper-window: "#fafafa"
  paper-surface: "#ffffff"
  paper-ink: "#0d0d10"
  paper-ink-muted: "#6b6b75"
  paper-amethyst: "#6b538a"
typography:
  headline:
    fontFamily: "Geist, Inter, Segoe UI Variable, system-ui, sans-serif"
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.028em"
  body:
    fontFamily: "Geist, Inter, Segoe UI Variable, system-ui, sans-serif"
    fontSize: "13.5px"
    fontWeight: 400
    lineHeight: 1.62
  title:
    fontFamily: "Geist, Inter, Segoe UI Variable, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 450
    lineHeight: 1.4
  label:
    fontFamily: "Geist, Inter, Segoe UI Variable, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 500
    lineHeight: 1.3
  telemetry:
    fontFamily: "Geist Mono, Cascadia Code, ui-monospace, monospace"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.3
rounded:
  xs: "6px"
  sm: "8px"
  md: "12px"
  lg: "15px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
components:
  button-primary:
    backgroundColor: "{colors.bone-primary}"
    textColor: "{colors.bone-primary-ink}"
    rounded: "{rounded.sm}"
    size: "28px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.ink-muted}"
    rounded: "{rounded.xs}"
    size: "26px"
  suggestion-card:
    backgroundColor: "{colors.obsidian-surface}"
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.md}"
    padding: "11px 13px"
  composer:
    backgroundColor: "{colors.obsidian-surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "3px 5px 3px 7px"
  chip-selected:
    backgroundColor: "{colors.amethyst-wash}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
  run-control:
    backgroundColor: "{colors.obsidian-raised}"
    textColor: "{colors.ink}"
    rounded: "{rounded.xs}"
    size: "26px"
---

# Design System: Agate

## Overview

**Creative North Star: "The Quiet Operator"**

Agate is a precise tool that does its work out of the way. Its surfaces are dark obsidian layers separated by hairlines, its type is small, exact and calm, and it carries a single smoked-amethyst accent that appears only where Agate is acting, selected or live. Nothing on screen is decorative: every mark either tells the person what is happening or lets them act.

The panel is dense in the way a good instrument is dense. Telemetry (timings, counts) is set in mono and pushed to the right edge; prose answers get generous line height and a readable measure. A light "Paper" theme mirrors the same structure with deeper amethyst for contrast.

On top of web pages and the Windows desktop, Agate's presence (edge glow, cursor ring, Stop pill) is the one place colour is allowed to glow, because it is functional: it marks where an agent is working, and it can be switched off.

**Key Characteristics:**
- Obsidian tonal layers with hairline borders; no gradients on panel surfaces.
- One accent (smoked amethyst) used for selection, focus and live state only.
- Monochrome primary action (bone on obsidian, ink on paper).
- Mono telemetry, sans everything else.
- Honest state labels: Working, Paused, Failed after, Stopped after.

## Colors

A near-black neutral ladder with a single muted violet; status colours appear only to report outcomes.

### Primary
- **Smoked Amethyst** (`smoked-amethyst`): the accent. Selected provider, focus rings, the live dot, toggles that are on, and the on-page presence glow.
- **Amethyst Light** (`amethyst-light`): accent text and icons on dark surfaces (links, pressed tool icons, tab chips).
- **Amethyst Wash** (`amethyst-wash`): background for selected rows and pressed icon buttons.

### Neutral
- **Obsidian Canvas / Window / Surface / Raised / Hover**: the five-step background ladder, darkest at the page edge, lightest under the pointer.
- **Ink / Ink Secondary / Ink Muted**: primary text, supporting text, and hints/timings. Ink Muted is the floor for readable text (at least 4.5:1 on Window).
- **Hairline / Hairline Strong**: dividers and control borders.
- **Bone Primary**: the primary action fill in dark; it flips to near-black ink in Paper.

### Status
- **Success / Warning / Danger**: done, paused or "no change", failed. Never decorative.

### Named Rules
**The One Accent Rule.** Smoked amethyst marks only what is selected, focused or live. If nothing is happening, the panel is monochrome.

**The Readable Floor Rule.** No text sits below Ink Muted in either theme; anything fainter is a divider, not text.

## Typography

**Body Font:** Geist (with Inter, Segoe UI Variable, system-ui)
**Label/Mono Font:** Geist Mono (with Cascadia Code, ui-monospace)

**Character:** Geist keeps the UI neutral and compact; Geist Mono is reserved for numbers that change (timings, elapsed seconds), so they sit still and line up.

### Hierarchy
- **Headline** (600, 18px, 1.25, -0.028em): the empty-state question only.
- **Body** (400, 13.5px, 1.62, max 68ch): agent answers and prose.
- **Title** (450, 13px): suggestions, user messages, setting names.
- **Label** (500, 12px): step rows, chips, footers, buttons, setting descriptions. 12px is the minimum for words.
- **Telemetry** (Geist Mono, 11px, tabular numbers): timings and counts only; word statuses ("no change", "failed") use Label.

### Named Rules
**The Mono Is For Numbers Rule.** Geist Mono sets numbers that change. Words never go in mono.

## Layout

A single narrow column sized to the browser side panel (about 360-480px). A fixed top bar (history, new chat, settings), a scrolling thread, and a docked composer at the bottom with the model and effort controls beneath it. Spacing steps are 4, 8, 12 and 16px; rows in the step list are 26px tall with 8px gaps. Popovers anchor to the dock and span the panel width minus 12px on each side.

## Elevation & Depth

Flat at rest. Depth comes from the obsidian tonal ladder and hairline borders; shadows appear only on things that float above the thread (model and effort popovers, the dock) and on the empty-state mark.

### Shadow Vocabulary
- **Small** (`0 1px 2px rgba(0,0,0,0.36)`): the composer, so it reads as an input.
- **Medium** (`0 10px 28px -6px rgba(0,0,0,0.56), 0 2px 6px rgba(0,0,0,0.34)`): the empty-state logo tile.
- **Float** (`0 20px 48px -10px rgba(0,0,0,0.68), 0 4px 12px rgba(0,0,0,0.42)`): popovers.

### Named Rules
**The Flat-By-Default Rule.** Panel surfaces never cast coloured shadows. A shadow means "this floats"; a glow means "an agent is acting here" and lives only in the on-page overlay.

## Shapes

Gently rounded rectangles throughout: 6px for small controls, 8px for buttons and rows, 12px for cards and the composer, 15px for popovers, full pills for toggles and the presence pill. Borders are 1px hairlines; there are no outlines-as-decoration.

## Components

### Buttons
- **Primary (Send):** bone fill on obsidian, 28px square, 8px radius. In Paper it flips to an ink fill.
- **Ghost icons (attach, show elements, copy):** transparent, Ink Muted, 26px, 6px radius; hover lifts to Surface Hover. Pressed state uses Amethyst Wash with Amethyst Light icon.
- **Run controls (Pause, Stop):** 26px squares on Raised with a strong hairline; Stop carries a red tint. Only shown while a run is live.

### Cards / Containers
- **Suggestions:** Surface fill, hairline border, 12px radius, 11px by 13px padding, chevron on the right; no shadow.
- **Settings groups:** Surface fill, hairline border, rows separated by hairlines.

### Inputs / Fields
- **Composer:** one pill-shaped field holding attach, show-elements, the text area and Send. Focus shifts the border to the accent border and the fill to Raised. While running it compacts and shows elapsed time with Pause and Stop.
- **Search (model picker):** Surface fill, hairline, search glyph, accessible name.

### Navigation
- **Top bar:** History on the left, New chat and Settings as ghost icons on the right.
- **Settings tabs:** a segmented control with a sliding Raised thumb.

### Step List (signature)
A vertical rail of 26px rows: icon, sentence-case action ('Typed into "Where to?"'), right-aligned mono timing, chevron to expand detail. Warnings use the warning icon and "no change"; failures use danger. The header reads Working, Paused (amber), Worked for, Failed after or Stopped after.

### Model Picker (signature)
An icon-only provider rail (logo, name in tooltip) beside a searchable model list grouped by vendor heading. A badge appears only when it says something (Active, Custom).

### Presence (signature)
On web pages: a soft amethyst edge glow, an agent cursor with a click ring, and a dark capsule pill at the top with live status and a Stop button. On the Windows desktop: the same capsule at the bottom of the target window, labelled with the agent name ("Claude · Clicking"), with a Stop button that never takes focus.

## Do's and Don'ts

### Do:
- **Do** keep the panel monochrome unless something is selected, focused or live.
- **Do** keep words at 12px or larger and text at Ink Muted or stronger.
- **Do** give every icon-only control an accessible name and a 24px+ target.
- **Do** say exactly what happened in state labels (Paused, Failed after 3.1s, no change).
- **Do** keep Stop reachable everywhere: panel, browser pill, desktop pill.

### Don't:
- **Don't** put coloured glows or shadows on panel surfaces; glow belongs only to the on-page presence overlay.
- **Don't** set words in Geist Mono.
- **Don't** add a second accent colour or gradients to panel surfaces.
- **Don't** repeat information on every row (for example a protocol badge that is the same everywhere).
- **Don't** remove state feedback for reduced motion; remove movement, keep the change.
