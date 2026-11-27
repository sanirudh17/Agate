/**
 * Zero-reasoning deterministic reflex engine (<1ms) for obvious single-intent
 * browser actions (e.g. "find and go with the option of word to pdf conversion",
 * "click Pricing", "open Settings") and post-click arrival confirmation.
 *
 * Strictly skips multi-step, form-fill, typing, Q&A, destructive, or ambiguous
 * tasks so those always go through the full LLM brain.
 */

const STOP_WORDS = new Set([
  "the", "a", "an", "to", "of", "in", "on", "at", "for", "with", "and", "or",
  "this", "that", "here", "there", "please", "can", "you", "could", "just",
  "website", "site", "page", "web", "screen", "option", "button", "link",
  "tab", "menu", "section", "tool", "feature", "converter", "conversion",
  "find", "go", "open", "click", "select", "choose", "navigate", "visit",
  "use", "press", "hit", "tap", "into", "from", "me", "my", "now", "it",
]);

const COMPLEX_TASK_RE =
  /\b(type|enter|fill|write|search|submit|login|sign\s*in|sign\s*up|register|upload|download|scroll|extract|list|count|compare|summarize|summarise|what|why|how|who|when|where|tell\s+me|read|copy|delete|remove|buy|purchase|checkout|send|post|reply|compose|comment|message|then|after\s+that|and\s+then|and\s+fill|and\s+type|and\s+enter|and\s+search|and\s+submit|and\s+report|and\s+tell|and\s+check)\b/i;

const SINGLE_CLICK_INTENT_RE =
  /\b(find|go\s+to|go\s+with|open|click|select|choose|navigate\s+to|visit|press|tap)\b/i;

function tokenize(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

function isClickable(el) {
  if (!el || el.disabled) return false;
  const tag = String(el.tag || "").toLowerCase();
  const role = String(el.role || "").toLowerCase();
  const type = String(el.type || "").toLowerCase();
  if (tag === "a" || tag === "button" || tag === "summary") return true;
  if (tag === "input" && (type === "submit" || type === "button")) return true;
  return ["link", "button", "tab", "menuitem", "option"].includes(role);
}

function matchesInOrder(haystack, tokens) {
  let cursor = 0;
  for (const tok of tokens) {
    const idx = haystack.indexOf(tok, cursor);
    if (idx < 0) return false;
    cursor = idx + tok.length;
  }
  return tokens.length >= 2;
}

function elementScore(el, targetTokens) {
  const label = String(el.label || "").toLowerCase();
  const text = String(el.text || "").toLowerCase();
  const href = String(el.href || "").toLowerCase();
  const primary = `${label} ${text}`.trim();
  const primaryTokens = new Set(primary.replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean));
  const hrefTokens = new Set(href.replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter(Boolean));

  let primaryHits = 0;
  let totalHits = 0;
  for (const tok of targetTokens) {
    if (primaryTokens.has(tok) || primary.includes(tok)) {
      primaryHits += 1;
      totalHits += 1;
    } else if (hrefTokens.has(tok) || href.includes(tok)) {
      totalHits += 1;
    }
  }
  if (totalHits < targetTokens.length) return 0;

  // Prefer concise exact-label and in-order matches ("Word to PDF" beats "PDF to Word")
  const primaryWordCount = Math.max(1, primaryTokens.size);
  const density = primaryHits / primaryWordCount;
  let score = primaryHits * 60 + totalHits * 30 + Math.round(density * 50);
  if (matchesInOrder(primary, targetTokens)) score += 70;
  if (matchesInOrder(href, targetTokens)) score += 30;
  if (primary === targetTokens.join(" ")) score += 80;
  if (el.tag === "a" || el.role === "link") score += 10;
  if (el.href && targetTokens.every((t) => href.includes(t))) score += 25;
  // Penalize overly long paragraph-like labels
  if (primary.length > 60) score -= 40;
  return score;
}

/**
 * Extract an explicit search query from tasks like:
 * - `Go to Wikipedia, search for "Nikola Tesla", and give me 3 short bullet points about him.`
 * - `Search for Alan Turing and summarize`
 */
export function extractSearchQuery(task) {
  const s = String(task || "").trim();
  const quoted = s.match(/\b(?:search|look\s+up|find)\s+(?:for\s+)?["'“”]([^"'“”]{2,80})["'“”]/i);
  if (quoted) return quoted[1].trim();
  const unquoted = s.match(
    /\b(?:search\s+for|look\s+up)\s+([a-z0-9][a-z0-9 ._-]{1,60}?)(?=\s*(?:,|;|\band\b|\bthen\b|\bon\b|\bto\b|[.!?]|$))/i,
  );
  return unquoted ? unquoted[1].trim() : "";
}

function findPrimarySearchInput(elements = []) {
  let best = null;
  let bestScore = 0;
  for (const el of elements) {
    if (!el || el.disabled || el.readonly) continue;
    const tag = String(el.tag || "").toLowerCase();
    const role = String(el.role || "").toLowerCase();
    const type = String(el.type || "").toLowerCase();
    if (tag !== "input" && role !== "searchbox" && role !== "combobox") continue;
    if (tag === "input" && !["", "text", "search"].includes(type)) continue;
    const hay = `${el.label || ""} ${el.placeholder || ""} ${el.text || ""} ${el.name || ""}`.toLowerCase();
    let score = 0;
    if (role === "searchbox" || type === "search") score += 60;
    if (/\bsearch\b/.test(hay)) score += 50;
    if (/\bfind\b|\bquery\b/.test(hay)) score += 20;
    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return bestScore >= 50 ? best : null;
}

/**
 * Attempt a zero-LLM deterministic decision when the intent is an unambiguous
 * single-click navigation, search submission, or post-click arrival confirmation.
 * Returns null whenever LLM reasoning is actually needed.
 */
export function tryReflexDecision({ task, observation, history = [], step = 1 } = {}) {
  const cleanTask = String(task ?? "").trim();
  if (!cleanTask || !observation || observation.restricted) return null;

  // Reflex 0 (Deterministic Search Submit):
  // On step 1, if the user explicitly asks to `search for "<query>"` and the current page
  // has an unmistakable search input (e.g. Wikipedia "Search Wikipedia") and we aren't already
  // on the target article, type + submit immediately in <1ms so the LLM never wastes 30s
  // on Main_Page or prematurely answers from memory!
  const searchQuery = extractSearchQuery(cleanTask);
  if (searchQuery && step === 1) {
    const alreadyTyped = Array.isArray(history) && history.some((h) => (h?.tool || h?.action?.tool) === "page.type");
    const qTokens = searchQuery.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
    const titleLow0 = String(observation.title || "").toLowerCase();
    const urlLow0 = String(observation.url || "").toLowerCase();
    const alreadyOnTarget =
      qTokens.length > 0 && (qTokens.every((w) => titleLow0.includes(w)) || qTokens.every((w) => urlLow0.includes(w)));
    if (!alreadyTyped && !alreadyOnTarget) {
      const searchEl = findPrimarySearchInput(observation.elements || []);
      const sid = searchEl ? String(searchEl.id || searchEl.ref || "").replace(/^@/, "") : "";
      if (sid) {
        return {
          thought: `Search "${searchQuery.slice(0, 32)}"`,
          done: false,
          actions: [{ tool: "page.type", args: { elementId: sid, text: searchQuery, clear: true, submit: true } }],
          reflex: true,
        };
      }
    }
  }

  if (COMPLEX_TASK_RE.test(cleanTask)) return null;
  if (!SINGLE_CLICK_INTENT_RE.test(cleanTask)) return null;

  const targetTokens = tokenize(cleanTask);
  if (targetTokens.length === 0 || targetTokens.length > 5) return null;

  const urlLow = String(observation.url || "").toLowerCase();
  const titleLow = String(observation.title || "").toLowerCase();

  // Reflex 1 (Arrival confirmation): after we clicked on step >= 2, if the new
  // URL or title clearly matches all target tokens, finish immediately in 0ms!
  const clickedBefore =
    step >= 2 &&
    Array.isArray(history) &&
    history.some((h) => h?.tool === "page.click" || h?.action?.tool === "page.click");

  if (clickedBefore) {
    const urlMatches = targetTokens.every((t) => urlLow.includes(t));
    const titleMatches = targetTokens.every((t) => titleLow.includes(t));
    if (urlMatches || titleMatches) {
      const label = observation.title || observation.url || "target page";
      return {
        thought: `Arrived at ${label.slice(0, 48)}`,
        done: true,
        summary: `Opened ${label} (${observation.url}).`,
        actions: [],
        reflex: true,
      };
    }
  }

  // Reflex 2 (Step 1 unambiguous click): only fire on step 1 so we never loop-click
  if (step !== 1) return null;
  const elements = Array.isArray(observation.elements) ? observation.elements : [];
  if (!elements.length) return null;

  const scored = [];
  for (const el of elements) {
    if (!isClickable(el)) continue;
    const score = elementScore(el, targetTokens);
    if (score > 0) scored.push({ el, score });
  }
  if (!scored.length) return null;

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  const second = scored[1];

  // Require high confidence: either unique match, or best points to same href as runner-up,
  // or best beats runner-up by a clear margin.
  const sameHrefAsRunnerUp = Boolean(second && best.el.href && second.el.href === best.el.href);
  const unambiguous = !second || sameHrefAsRunnerUp || best.score >= second.score + 20;
  if (!unambiguous || best.score < 90) return null;

  const id = String(best.el.id || best.el.ref || "").replace(/^@/, "");
  if (!id) return null;
  const name = (best.el.label || best.el.text || id).slice(0, 40);
  return {
    thought: `Click ${name}`,
    done: false,
    actions: [{ tool: "page.click", args: { elementId: id } }],
    reflex: true,
  };
}
