/**
 * Compact accessibility/DOM snapshot formatters inspired by Vercel's `agent-browser`
 * (`@e1` browser refs) and `agent-desktop` (`@d1` OS UI Automation refs).
 *
 * Emits a token-efficient text tree that LLMs parse faster and more accurately
 * than verbose JSON blobs.
 */

export function normalizeRef(id) {
  const raw = String(id ?? "").trim();
  return raw.startsWith("@") ? raw.slice(1) : raw;
}

/**
 * Parse a browser ref, supporting both top-frame (`e1`, `@e1`) and
 * OpenBase-style cross-origin iframe refs (`f2e1`, `@f2e1`).
 */
export function parseFrameRef(id) {
  const fullId = normalizeRef(id);
  const m = /^f(\d+)(e\d+)$/i.exec(fullId);
  if (m) {
    return { frameId: Number(m[1]), localId: m[2].toLowerCase(), fullId: `f${m[1]}${m[2].toLowerCase()}` };
  }
  return { frameId: null, localId: fullId, fullId };
}

function browserRoleFor(el) {
  if (el.role) return el.role;
  if (el.tag === "a") return "link";
  if (el.tag === "button") return "button";
  if (el.tag === "select") return "combobox";
  if (el.tag === "textarea") return "textbox";
  if (el.tag === "input") {
    const t = (el.type || "text").toLowerCase();
    if (t === "checkbox") return "checkbox";
    if (t === "radio") return "radio";
    if (t === "submit" || t === "button" || t === "reset") return "button";
    if (t === "search") return "searchbox";
    return "textbox";
  }
  return el.tag || "element";
}

function quote(value, max = 80) {
  const clean = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return '""';
  const clipped = clean.length > max ? `${clean.slice(0, max)}…` : clean;
  return JSON.stringify(clipped);
}

/**
 * Format a browser perception object into a compact `agent-browser`-style
 * interactive snapshot tree with `@eN` refs.
 */
export function formatBrowserSnapshot(perception, { interactiveOnly = true, includeText = true, textLimit = 1200 } = {}) {
  if (!perception) return "(empty observation)";
  const lines = [];
  lines.push(`URL: ${perception.url ?? ""}`);
  lines.push(`Title: ${perception.title ?? "(untitled)"}`);
  if (perception.viewport) {
    const s = perception.scroll ?? { x: 0, y: 0, height: perception.viewport.height };
    lines.push(
      `Viewport: ${perception.viewport.width}x${perception.viewport.height} | Scroll: ${s.x},${s.y} / ${s.height ?? "?"}`,
    );
  }
  if (perception.meta?.unknown) {
    lines.push(`Warning: ${perception.meta.warning}`);
  }
  if (perception.verdict?.kind && perception.verdict.kind !== "ok") {
    lines.push(`Verdict: ${perception.verdict.kind}${perception.verdict.reason ? ` — ${perception.verdict.reason}` : ""}`);
  }
  if (Array.isArray(perception.frames) && perception.frames.length) {
    const origins = perception.frames.map((f) => `f${f.frameId}:${f.origin || f.url || "frame"}`).slice(0, 8);
    lines.push(`Cross-origin frames (${perception.frames.length}): ${origins.join(", ")}`);
  }
  if (perception.restricted) {
    lines.push(
      "This tab is blank or browser-internal (new tab / about: / chrome:// / edge://). " +
        "It has no page content: call page.navigate({ url }) or tabs.open({ url }) with a full https:// URL to continue.",
    );
  }
  if (perception.selection?.text) {
    lines.push(`Selection: ${quote(perception.selection.text, 160)}`);
  }

  const elements = perception.elements ?? [];
  lines.push(`Interactive elements (${elements.length}):`);
  for (const el of elements) {
    const ref = el.ref ?? `@${el.id}`;
    const role = browserRoleFor(el);
    const name = el.label || el.text || el.name || "";
    const parts = [`- ${role}`];
    if (name) parts.push(quote(name, 80));
    parts.push(`[${ref}]`);

    if (el.tag === "input" && el.type && el.type !== "text" && role === "textbox") {
      parts.push(`type=${el.type}`);
    }
    if (el.value !== null && el.value !== undefined && el.value !== "") {
      // A document body's text is the content itself (a letter in Word): keep it, not just a peek.
      parts.push(`value=${quote(el.value, /^document$/i.test(String(el.role || "")) ? 2500 : 60)}`);
    } else if (role === "textbox" || role === "searchbox") {
      parts.push('value=""');
    }
    if (el.placeholder) parts.push(`placeholder=${quote(el.placeholder, 50)}`);
    if (el.checked !== null && el.checked !== undefined) parts.push(`checked=${el.checked}`);
    if (el.expanded === true || el.expanded === false) parts.push(`expanded=${el.expanded}`);
    if (el.selected === true) parts.push("selected");
    if (el.pressed === true) parts.push("pressed");
    if (el.invalid === true) parts.push("invalid");
    if (el.required === true) parts.push("required");
    if (el.disabled) parts.push("disabled");
    if (el.readonly) parts.push("readonly");
    if (el.context) parts.push(`in ${quote(el.context, 48)}`);
    if (el.frameOrigin) parts.push(`frame=${quote(el.frameOrigin, 40)}`);
    if (el.href) parts.push(`href=${quote(el.href, 60)}`);
    if (Array.isArray(el.options) && el.options.length) {
      const opts = el.options
        .filter((o) => o.value !== "")
        .slice(0, 10)
        .map((o) => o.value || o.text);
      parts.push(`options=${JSON.stringify(opts)}`);
    }
    lines.push(parts.join(" "));
  }

  if (!interactiveOnly && perception.axSummary?.nodes?.length) {
    lines.push(`AXTree (${perception.axSummary.totalNodes} total, showing ${Math.min(25, perception.axSummary.nodes.length)}):`);
    for (const node of perception.axSummary.nodes.slice(0, 25)) {
      lines.push(`  - ${node.role}${node.name ? ` ${quote(node.name, 60)}` : ""}`);
    }
  }

  if (includeText && perception.text) {
    // Line breaks stay: appended sections (joined table rows, image text) are one item per line.
    const excerpt = String(perception.text).replace(/[^\S\n]+/g, " ").replace(/ ?\n\s*/g, "\n").trim().slice(0, textLimit);
    if (excerpt) {
      lines.push("");
      lines.push(`Visible text: ${excerpt}`);
    }
  }

  return lines.join("\n");
}

/**
 * Format a Windows UI Automation desktop snapshot into a compact `agent-desktop`-style
 * interactive tree with `@dN` refs.
 */
export function formatDesktopSnapshot(snapshot) {
  if (!snapshot) return "(empty desktop snapshot)";
  const lines = [];
  lines.push(`Window: ${snapshot.windowTitle ?? "(unknown)"} (gen=${snapshot.gen ?? 0}, total=${snapshot.totalCount ?? snapshot.elements?.length ?? 0})`);
  if (snapshot.statusBar) {
    lines.push(`StatusBar: ${snapshot.statusBar}`);
  }
  // An Excel sheet's cells (Value2: raw numbers, no thousands separators), read from the workbook.
  // The folder a File Explorer window shows, from the Shell: names with extensions, sizes, dates.
  if (snapshot.folder) {
    lines.push(`Folder: ${snapshot.folder}`);
  }
  if (snapshot.sheet) {
    lines.push(`Cells: ${snapshot.sheet}`);
  }
  if (snapshot.diff?.isDiff) {
    lines.push(
      `Diff vs previous: +${snapshot.diff.addedCount} added, ~${snapshot.diff.changedCount} changed, -${snapshot.diff.removedCount} removed`,
    );
  }
  const elements = snapshot.elements ?? [];
  lines.push(`Interactive controls (${elements.length}):`);
  for (const el of elements) {
    const parts = [`- ${el.role || "Control"}`];
    if (el.name) parts.push(quote(el.name, 80));
    parts.push(`[${el.ref}]`);
    if (el.automationId) parts.push(`id=${quote(el.automationId, 40)}`);
    if (el.value !== null && el.value !== undefined && el.value !== "") {
      // A document body's text is the content itself (a letter in Word): keep it, not just a peek.
      parts.push(`value=${quote(el.value, /^document$/i.test(String(el.role || "")) ? 2500 : 60)}`);
    }
    if (el.enabled === false) parts.push("disabled");
    // Patterns and rects are for --json consumers; in text they only cost the agent tokens.
    if (Array.isArray(el.patterns) && el.patterns.includes("Scroll")) parts.push("scrollable");
    lines.push(parts.join(" "));
  }
  const texts = Array.isArray(snapshot.texts) ? snapshot.texts : [];
  if (texts.length) {
    lines.push(`Text (${texts.length}):`);
    for (const t of texts) lines.push(`- ${quote(t, 160)}`);
  }
  if (snapshot.truncated) {
    lines.push(`... ${snapshot.remainingCount || "more"} not shown (snapshot limit — pass --ref @dParent or higher --max-nodes)`);
  }
  return lines.join("\n");
}
