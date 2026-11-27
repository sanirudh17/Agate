/**
 * Action-change reporting & incremental snapshot diffing.
 *
 * Cuts LLM token usage by 80-90% on repeated snapshots and returns immediate
 * what-changed deltas on every click/fill/select/press without extra round-trips.
 */

function roleOf(el) {
  if (el.role) return el.role;
  if (el.tag === "a") return "link";
  if (el.tag === "button") return "button";
  if (el.tag === "select") return "combobox";
  if (el.tag === "textarea") return "textbox";
  if (el.tag === "input") {
    const t = String(el.type || "text").toLowerCase();
    if (t === "checkbox") return "checkbox";
    if (t === "radio") return "radio";
    if (t === "submit" || t === "button" || t === "reset") return "button";
    if (t === "search") return "searchbox";
    return "textbox";
  }
  return el.tag || "element";
}

function nameOf(el) {
  return String(el.label || el.text || el.placeholder || el.name || "").replace(/\s+/g, " ").trim().slice(0, 80);
}

function sigOf(el) {
  return `${roleOf(el)}|${nameOf(el)}|${el.value ?? ""}|${el.checked ?? ""}|${el.disabled ? "1" : "0"}|${el.href ?? ""}`;
}

function identitySigOf(el) {
  return `${roleOf(el)}|${nameOf(el)}`;
}

function refOf(el) {
  return el.ref || `@${el.id}`;
}

function formatRow(el) {
  const parts = [`${roleOf(el)}`];
  const nm = nameOf(el);
  if (nm) parts.push(JSON.stringify(nm));
  parts.push(`[${refOf(el)}]`);
  if (el.value !== null && el.value !== undefined && el.value !== "") {
    parts.push(`value=${JSON.stringify(String(el.value).slice(0, 60))}`);
  }
  if (el.checked !== null && el.checked !== undefined) {
    parts.push(`checked=${el.checked}`);
  }
  if (el.disabled) parts.push("disabled");
  return parts.join(" ");
}

/**
 * Compute a compact structural diff between two browser perception objects.
 */
export function diffBrowserSnapshots(before, after) {
  if (!after) {
    return { samePage: false, urlChanged: null, titleChanged: null, added: [], changed: [], removed: [], rebound: [], unchanged: 0 };
  }
  if (!before) {
    return {
      samePage: false,
      urlChanged: null,
      titleChanged: null,
      added: after.elements ?? [],
      changed: [],
      removed: [],
      rebound: [],
      unchanged: 0,
    };
  }

  const samePage = before.url === after.url;
  const urlChanged = before.url !== after.url ? { from: before.url, to: after.url } : null;
  const titleChanged = before.title !== after.title ? { from: before.title, to: after.title } : null;

  const oldByRef = new Map();
  for (const el of before.elements ?? []) oldByRef.set(refOf(el), el);

  const nowRefs = new Set();
  const added = [];
  const changed = [];
  let unchanged = 0;

  for (const el of after.elements ?? []) {
    const r = refOf(el);
    nowRefs.add(r);
    const prev = oldByRef.get(r);
    if (!prev) {
      added.push(el);
    } else if (sigOf(prev) !== sigOf(el)) {
      changed.push({ before: prev, after: el });
    } else {
      unchanged += 1;
    }
  }

  const removed = [];
  for (const el of before.elements ?? []) {
    if (!nowRefs.has(refOf(el))) removed.push(el);
  }

  // Detect SPA re-renders where an element kept its (role, name) under a new @eN ref
  const removedByIdentity = new Map();
  for (const el of removed) {
    const k = identitySigOf(el);
    if (!nameOf(el)) continue;
    const list = removedByIdentity.get(k) ?? [];
    list.push(el);
    removedByIdentity.set(k, list);
  }
  const rebound = [];
  const reboundNewRefs = new Set();
  const reboundOldRefs = new Set();
  for (const el of added) {
    const k = identitySigOf(el);
    const bucket = removedByIdentity.get(k);
    if (bucket && bucket.length) {
      const oldEl = bucket.shift();
      rebound.push({ from: refOf(oldEl), to: refOf(el), role: roleOf(el), name: nameOf(el) });
      reboundNewRefs.add(refOf(el));
      reboundOldRefs.add(refOf(oldEl));
    }
  }

  return {
    samePage,
    urlChanged,
    titleChanged,
    added: added.filter((e) => !reboundNewRefs.has(refOf(e))),
    changed,
    removed: removed.filter((e) => !reboundOldRefs.has(refOf(e))),
    rebound,
    unchanged,
  };
}

/**
 * Format a compact, LLM-friendly post-action change report.
 */
export function formatBrowserChanges(diff, { maxLines = 25 } = {}) {
  if (!diff) return "";
  const lines = [];
  if (diff.urlChanged) lines.push(`URL: ${diff.urlChanged.from} -> ${diff.urlChanged.to}`);
  if (diff.titleChanged) lines.push(`Title: ${diff.titleChanged.to}`);

  if (!diff.samePage && diff.urlChanged) {
    lines.push(`New page (${(diff.added?.length ?? 0) + (diff.unchanged ?? 0) + (diff.changed?.length ?? 0)} interactive controls)`);
    return lines.join("\n");
  }

  for (const rb of (diff.rebound ?? []).slice(0, 6)) {
    lines.push(`↻ ${rb.from}→${rb.to} ${rb.role} ${JSON.stringify(rb.name)}`);
  }
  for (const item of (diff.changed ?? []).slice(0, maxLines)) {
    const wasVal = item.before.value !== item.after.value
      ? ` (was ${item.before.value ? JSON.stringify(String(item.before.value).slice(0, 40)) : "empty"})`
      : item.before.checked !== item.after.checked
        ? ` (was checked=${item.before.checked})`
        : "";
    lines.push(`~ ${formatRow(item.after)}${wasVal}`);
  }
  for (const el of (diff.added ?? []).slice(0, maxLines)) {
    lines.push(`+ ${formatRow(el)}`);
  }
  for (const el of (diff.removed ?? []).slice(0, 10)) {
    lines.push(`- ${formatRow(el)}`);
  }
  if (!lines.length) {
    return `(no visible change; ${diff.unchanged} unchanged)`;
  }
  if (diff.unchanged > 0) {
    lines.push(`(${diff.unchanged} unchanged)`);
  }
  return lines.join("\n");
}

/**
 * Decide whether an incremental diff snapshot is cleaner than re-printing the full page.
 * Returns null if a full snapshot should be printed instead.
 */
export function buildIncrementalSnapshotText(before, after, { maxChangedShare = 0.4 } = {}) {
  if (!before || !after || before.url !== after.url) return null;
  const total = (after.elements ?? []).length;
  if (total === 0) return null;
  const diff = diffBrowserSnapshots(before, after);
  const deltaCount = diff.added.length + diff.changed.length + diff.removed.length;
  if (deltaCount / Math.max(1, total) > maxChangedShare) return null;

  const header = [
    `URL: ${after.url}`,
    `Title: ${after.title ?? "(untitled)"}`,
    `Incremental diff (+${diff.added.length} added, ~${diff.changed.length} changed, -${diff.removed.length} removed, ${diff.unchanged} unchanged; pass --full for complete snapshot):`,
  ];
  const body = formatBrowserChanges(diff, { maxLines: 40 });
  return `${header.join("\n")}\n${body}`;
}

/**
 * Find the best unambiguous replacement element in a fresh observation when a ref
 * went stale due to SPA redraw (auto-rebind `↻ @e14→@e352`).
 */
export function findReboundElement(staleMeta, freshElements = []) {
  if (!staleMeta) return null;
  const targetRole = staleMeta.role;
  const targetName = String(staleMeta.name ?? "").trim().toLowerCase();
  if (!targetName) return null;

  const matches = freshElements.filter((el) => {
    const r = roleOf(el);
    const n = nameOf(el).toLowerCase();
    return n === targetName && (!targetRole || r === targetRole);
  });
  if (matches.length === 1) return matches[0];
  return null;
}

/**
 * Match elements semantically without needing a ref first (`find label/role/text`).
 */
export function matchSemanticElement(elements = [], { kind = "any", query = "", role = "", name = "" } = {}) {
  const q = String(query || name || "").trim().toLowerCase();
  const wantRole = String(role || "").trim().toLowerCase();
  const candidates = [];

  for (const el of elements) {
    const r = roleOf(el).toLowerCase();
    const label = String(el.label || "").toLowerCase();
    const text = String(el.text || "").toLowerCase();
    const ph = String(el.placeholder || "").toLowerCase();
    const nm = String(el.name || "").toLowerCase();
    const combined = `${label} ${text} ${ph} ${nm}`.trim();

    if (wantRole && r !== wantRole) continue;
    if (kind === "label") {
      if (label === q || ph === q) candidates.push({ el, score: 100 });
      else if (label.includes(q) || ph.includes(q)) candidates.push({ el, score: 70 });
    } else if (kind === "role") {
      if (!q) candidates.push({ el, score: 60 });
      else if (label === q || text === q) candidates.push({ el, score: 100 });
      else if (combined.includes(q)) candidates.push({ el, score: 75 });
    } else if (kind === "text") {
      if (text === q || label === q) candidates.push({ el, score: 100 });
      else if (text.includes(q) || label.includes(q)) candidates.push({ el, score: 75 });
    } else {
      if (label === q || text === q || ph === q) candidates.push({ el, score: 100 });
      else if (combined.includes(q)) candidates.push({ el, score: 70 });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.el ?? null;
}

/**
 * Format a compact `form` inventory: every field with label, value, required, and ref.
 */
export function formatFormSummary(perception) {
  const elements = perception?.elements ?? [];
  const fields = elements.filter((el) => {
    const tag = String(el.tag || "").toLowerCase();
    const type = String(el.type || "").toLowerCase();
    if (tag === "textarea" || tag === "select") return true;
    if (tag === "input" && !["submit", "button", "reset", "hidden"].includes(type)) return true;
    const role = String(el.role || "").toLowerCase();
    return ["textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "spinbutton"].includes(role);
  });

  const lines = [`URL: ${perception?.url ?? ""}`, `Form fields (${fields.length}):`];
  for (const el of fields) {
    const parts = [`- ${roleOf(el)}`];
    const nm = nameOf(el);
    if (nm) parts.push(JSON.stringify(nm));
    parts.push(`[${refOf(el)}]`);
    if (el.type && el.tag === "input") parts.push(`type=${el.type}`);
    if (el.value !== null && el.value !== undefined) parts.push(`value=${JSON.stringify(String(el.value).slice(0, 60))}`);
    if (el.checked !== null && el.checked !== undefined) parts.push(`checked=${el.checked}`);
    if (el.required) parts.push("required");
    if (el.disabled) parts.push("disabled");
    if (el.readonly) parts.push("readonly");
    if (Array.isArray(el.options) && el.options.length) {
      parts.push(`options=${JSON.stringify(el.options.slice(0, 12).map((o) => o.text || o.value))}`);
    }
    lines.push(parts.join(" "));
  }
  return { fields, text: lines.join("\n") };
}
