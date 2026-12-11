/**
 * OpenBase-inspired structured page verdicts & closest-element recovery.
 *
 * Classifies every browser observation into an actionable verdict (`ok`, `bot_check`,
 * `2fa`, `sign_in`, `rate_limited`, `error_page`, `canvas_only`) so planners and MCP
 * agents immediately know whether to act, wait for rate-limit cooldown, report a 404,
 * switch to visual/canvas tools, or hand off to a human.
 *
 * IMPORTANT: `bot_check`, `2fa`, and `sign_in` strictly trigger human-in-the-loop
 * handoff — Agate never attempts automated CAPTCHA or anti-bot bypasses.
 */

const BLANK_URL_RE = /^(?:about:blank|(?:edge|chrome|brave|opera|vivaldi):\/\/(?:newtab|startpage|blank)\/?)/i;

/**
 * Classify a browser observation into a structured page verdict.
 */
export function classifyPageVerdict(observation = {}) {
  const url = String(observation?.url || "");
  const title = String(observation?.title || "");
  const text = String(observation?.text || "");
  const elements = Array.isArray(observation?.elements) ? observation.elements : [];
  const handoff = observation?.handoff;
  const hay = `${title}\n${text}`.slice(0, 3500);
  const shortPage = text.trim().length < 1800;

  // 1. Explicit handoff detected by content.js or cross-origin frame observer
  if (handoff?.required) {
    const kind = handoff.kind === "2fa" ? "2fa" : handoff.kind === "sign_in" ? "sign_in" : "bot_check";
    return {
      kind,
      subkind: handoff.kind || kind,
      humanRequired: true,
      reason: handoff.reason || `Human verification (${handoff.kind || kind}) required — hand off to user.`,
    };
  }

  // 2. Rate limiting (HTTP 429 / Retry-After phrasing)
  if (
    shortPage &&
    /\b(429\s+too many requests|too many requests|rate limit(?:ed| exceeded)|slow down and try again)\b/i.test(hay)
  ) {
    const waitMatch = hay.match(/(?:retry|try again|wait)\s+(?:in|after)\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m)\b/i);
    let retryAfterSec = null;
    if (waitMatch) {
      const n = Number(waitMatch[1]);
      const unit = waitMatch[2].toLowerCase();
      retryAfterSec = unit.startsWith("m") ? n * 60 : n;
    }
    return {
      kind: "rate_limited",
      humanRequired: false,
      ...(retryAfterSec ? { retryAfterSec } : {}),
      reason: retryAfterSec
        ? `Rate limited (HTTP 429); site asks to wait ~${retryAfterSec}s before retrying.`
        : "Rate limited (HTTP 429 / too many requests); pause before retrying.",
    };
  }

  // 3. Dedicated error / removed pages (404, 410, 500, 502, 503)
  const topHay = `${title}\n${text.slice(0, 1400)}`;
  const titleIsError = /\b(404|page not found|not found|410 gone|500 internal server error|502 bad gateway|503 service unavailable)\b/i.test(title);
  const bodyIsError =
    (shortPage || text.trim().length < 3600) &&
    /\b(404\s*(?:error|not found)?|page (?:not found|doesn'?t exist|could not be found|has been removed)|this (?:course|page|item|listing) (?:is no longer available|has been removed|was not found)|we (?:couldn'?t|were not able to|are unable to) find (?:the|that) page|sorry,\s+we can'?t find that page)\b/i.test(
      shortPage ? hay : topHay,
    );
  if (titleIsError || bodyIsError) {
    const codeMatch = `${title} ${topHay}`.match(/\b(404|410|500|502|503)\b/);
    return {
      kind: "error_page",
      statusCode: codeMatch ? Number(codeMatch[1]) : 404,
      humanRequired: false,
      reason: `Error or removed page detected (${codeMatch ? `HTTP ${codeMatch[1]}` : "not found"}).`,
    };
  }

  // 3b. Access-blocked / anti-bot interstitial pages (strictly human handoff — never automated bypass)
  if (
    shortPage &&
    elements.length <= 14 &&
    /\b(experiencing an access issue|access (?:to this page )?(?:has been )?(?:denied|blocked|restricted)|verify you are (?:a )?human|i am human|confirm (?:that )?you(?:'re| are) (?:a )?human|click the button below to continue shopping|sorry,\s*we just need to make sure you'?re not a robot|enter the characters you see|type the characters you see|unusual traffic from your computer|checking (?:if the site connection is secure|your browser before accessing)|enable javascript and cookies to continue|pardon our interruption)\b/i.test(
      hay,
    )
  ) {
    return {
      kind: "bot_check",
      subkind: "access_blocked",
      humanRequired: true,
      reason: "Site access/bot verification wall detected — hand off to user or continue in an authenticated real browser tab.",
    };
  }

  // 4. Dedicated sign-in wall (password field present on a short/focused login screen)
  const hasPasswordField = elements.some(
    (el) => String(el?.type || "").toLowerCase() === "password" || /\bpassword\b/i.test(String(el?.label || el?.placeholder || "")),
  );
  const looksLikeLoginUrl = /\/(login|signin|sign-in|auth|oauth|sso|accounts\.google\.com)/i.test(url);
  if (hasPasswordField && (looksLikeLoginUrl || (shortPage && elements.length <= 18))) {
    return {
      kind: "sign_in",
      humanRequired: true,
      reason: "Sign-in wall with password field detected — hand off to user to authenticate.",
    };
  }

  // 5. Canvas-only / non-DOM visual surface (maps, drawing apps, games, WebGL)
  if (url && !BLANK_URL_RE.test(url) && !observation?.restricted && elements.length === 0 && text.trim().length < 200) {
    return {
      kind: "canvas_only",
      humanRequired: false,
      reason: "No DOM interactive controls detected (canvas/visual surface) — use gridded screenshot + page.clickAt/page.dragAt or Dexter page.visualAct.",
    };
  }

  return { kind: "ok", humanRequired: false, reason: "" };
}

/**
 * OpenBase-style closest-element recovery: rank visible interactive elements against
 * a missed target/label query so the agent can pick the right live ref in one step.
 */
export function findClosestElements(elements = [], query = "", limit = 5) {
  if (!Array.isArray(elements) || !elements.length) return [];
  const raw = String(query ?? "").trim().toLowerCase();
  const tokens = raw.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);

  const scored = [];
  for (const el of elements) {
    if (!el) continue;
    const label = String(el.label || el.text || el.placeholder || el.name || "").replace(/\s+/g, " ").trim();
    if (!label) continue;
    const low = label.toLowerCase();
    let score = 0;
    if (raw) {
      if (low === raw) score += 20;
      else if (low.includes(raw)) score += 10;
      for (const tok of tokens) {
        if (low.includes(tok)) score += 3;
      }
    }
    const role = String(el.role || el.tag || "element").toLowerCase();
    const ref = el.ref || (el.id ? `@${String(el.id).replace(/^@/, "")}` : "");
    if (!ref) continue;
    scored.push({ ref, role, label: label.slice(0, 64), score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, Number(limit) || 5));
}
