/**
 * In-tab fast DOM perception + rich page reader + non-destructive on-screen
 * highlighter (never breaks React/SPA DOM) + verified action engine +
 * subtle warm hairline border & crisp GPU ghost agent cursor.
 */
(() => {
  if (window.__uaContentLoaded) return;
  window.__uaContentLoaded = true;

  const INTERACTIVE_SELECTOR = [
    "a[href]", "button", "input", "textarea", "select", "summary",
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
    '[role="tab"]', '[role="menuitem"]', '[role="option"]', '[role="textbox"]',
    '[role="combobox"]', '[role="switch"]', '[role="searchbox"]',
    // Menus of choices (Google Maps' review sort: "Newest", "Lowest rating") and other ARIA widgets.
    '[role="menuitemradio"]', '[role="menuitemcheckbox"]', '[role="treeitem"]', '[role="slider"]', '[role="spinbutton"]',
    '[contenteditable="true"]', '[tabindex]:not([tabindex="-1"])',
  ].join(",");

  const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();

  // ---- JS dialogs: answered by dialog-guard.js (MAIN world) while the agent acts; reported here ----
  const recentDialogs = [];
  // The page can dispatch this event too, so a report is only taken while Agate itself is acting
  // (its stamp is fresh), only in the known shape, and a few per action. The message is the page's
  // own text and is labelled that way, never as Agate's words.
  let lastStampAt = 0;
  let reportsSinceStamp = 0;
  window.addEventListener("agate:dialog", (event) => {
    try {
      if (!lastStampAt || Date.now() - lastStampAt > 20000 || reportsSinceStamp >= 5) return;
      const d = JSON.parse(event.detail);
      const type = ["alert", "confirm", "prompt"].includes(d?.type) ? d.type : null;
      const result = ["acknowledged", "accepted", "dismissed"].includes(d?.result) ? d.result : null;
      if (!type || !result) return;
      reportsSinceStamp++;
      recentDialogs.push({ type, result, pageText: String(d.message ?? "").slice(0, 300), at: Date.now() });
      if (recentDialogs.length > 20) recentDialogs.shift();
    } catch {
      /* ignore malformed */
    }
  });
  function stampAgentAction(args = {}) {
    const root = document.documentElement;
    if (!root) return;
    lastStampAt = Date.now();
    reportsSinceStamp = 0;
    root.setAttribute("data-agate-agent", String(lastStampAt));
    root.setAttribute("data-agate-dialog", args.dialog === "accept" ? "accept" : "dismiss");
    if (typeof args.promptText === "string") root.setAttribute("data-agate-prompt", args.promptText);
    else root.removeAttribute("data-agate-prompt");
    // Synchronous, so the page guard tells child frames before the action can post anything to them.
    try {
      window.dispatchEvent(new Event("agate:stamp"));
    } catch {
      /* ignore */
    }
  }
  function dialogsSince(t0) {
    return recentDialogs.filter((d) => d.at >= t0);
  }
  function withDialogs(res, t0) {
    const dialogs = dialogsSince(t0);
    if (!dialogs.length || !res || typeof res !== "object") return res;
    const dismissed = dialogs.find((d) => d.result === "dismissed");
    return {
      ...res,
      dialogs,
      ...(dismissed
        ? { dialogNote: `A ${dismissed.type}("${dismissed.pageText.slice(0, 120)}") was DISMISSED for safety; re-run with dialog:"accept" to accept it.` }
        : {}),
    };
  }

  // Set the moment this document starts unloading (link, form submit, location change), so a batch
  // never runs its next step on a page that is about to disappear.
  let leavingPage = false;
  window.addEventListener("beforeunload", () => { leavingPage = true; }, true);
  window.addEventListener("pagehide", () => { leavingPage = true; }, true);
  try {
    window.navigation?.addEventListener?.("navigate", (e) => {
      if (!e.destination?.sameDocument && !e.hashChange && !e.downloadRequest) leavingPage = true;
    });
  } catch {
    /* Navigation API unavailable */
  }

  /** Real condition wait (text / CSS selector / URL) driven by MutationObserver; works in background tabs. */
  function waitForPageCondition({ text = "", selector = "", urlContains = "", timeoutMs = 8000 } = {}) {
    const wantText = clean(text).toLowerCase();
    const wantSel = String(selector || "").trim();
    const wantUrl = String(urlContains || "").trim().toLowerCase();
    const matches = () => {
      if (wantSel) {
        try {
          if (!document.querySelector(wantSel)) return false;
        } catch {
          return false;
        }
      }
      if (wantUrl && !location.href.toLowerCase().includes(wantUrl)) return false;
      if (wantText && !clean(document.body?.innerText || "").toLowerCase().includes(wantText)) return false;
      return Boolean(wantSel || wantText || wantUrl);
    };
    const t0 = performance.now();
    return new Promise((resolve) => {
      if (matches()) {
        resolve({ matched: true, waitedMs: 0 });
        return;
      }
      let done = false;
      let queued = false;
      const finish = (matched) => {
        if (done) return;
        done = true;
        observer.disconnect();
        clearInterval(poll);
        clearTimeout(timer);
        resolve({ matched, waitedMs: Math.round(performance.now() - t0) });
      };
      // matches() reads the page's text (a full layout). A busy page mutates hundreds of times a
      // second, so a mutation checks at most every 100 ms; the 120 ms poll catches the rest.
      let lastCheck = 0;
      const check = () => {
        lastCheck = performance.now();
        if (matches()) finish(true);
      };
      const observer = new MutationObserver(() => {
        if (queued || performance.now() - lastCheck < 100) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          check();
        });
      });
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      const poll = setInterval(check, 120);
      const timer = setTimeout(() => finish(false), Math.max(100, Math.min(30000, Number(timeoutMs) || 8000)));
    });
  }

  let elementMap = new Map();
  let elementMetaMap = new Map();
  let observedUrl = "";
  let overlayHost = null;
  let cursorEl = null;
  let targetRingEl = null;
  let pillEl = null;
  let pillLabel = null;
  let highlightHost = null;
  let blockInput = false;
  let takeoverActive = false;
  let cursorPos = { x: -1, y: -1 };
  let matrixCanvas = null;
  let matrixRaf = 0;
  const CURSOR_TIP = { x: 4, y: 3 }; // arrow tip within the 28px cursor glyph (path starts at 3.5,2.5 of 24)
  const agentsSeen = new Map(); // agent id -> last seen ms

  // Agate draws its glow, cursor and pill only on a page the user is looking at: the tab is
  // showing AND its window has OS focus (the page itself, or Agate's side panel next to it).
  // Work in Agate's background window (or in a window the user has switched away from) runs
  // without any visuals, which also keeps screenshots clean.
  let panelFocused = false;
  function overlayInFront() {
    try {
      return document.visibilityState === "visible" && (document.hasFocus() || panelFocused);
    } catch {
      return false;
    }
  }

  function syncOverlayVisibility() {
    if (!overlayHost) return;
    const show = overlayInFront();
    overlayHost.style.display = show ? "" : "none";
    if (show) startMatrix();
  }
  window.addEventListener("focus", syncOverlayVisibility, true);
  window.addEventListener("blur", () => setTimeout(syncOverlayVisibility, 0), true);
  document.addEventListener("visibilitychange", syncOverlayVisibility, true);

  // One colour per agent so parallel agents are told apart; a single unnamed agent keeps Agate lavender.
  const AGENT_COLORS = ["#a98bdc", "#c48ce8", "#9b70de", "#d696d2", "#bea0eb", "#b478c8"]; // all amethyst shades
  function applyAgentIdentity(agent) {
    const id = String(agent || "").trim();
    const now = Date.now();
    if (id) agentsSeen.set(id, now);
    for (const [k, t] of agentsSeen) if (now - t > 20000) agentsSeen.delete(k);
    if (!overlayHost) return;
    const named = id && !id.startsWith("#");
    const crowd = agentsSeen.size > 1;
    let color = AGENT_COLORS[0];
    if (id && (named || crowd)) {
      let h = 0;
      for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      color = AGENT_COLORS[h % AGENT_COLORS.length];
    }
    overlayHost.style.setProperty("--ua-accent", color);
  }

  // Agate's mark: a small amethyst dot that sends out one faint ring at a time while working.
  // Paused turns it amber and still; done turns it green and still.
  const MX = { W: 14, H: 14 };
  const MX_PALETTE = {
    working: [169, 139, 220],
    stopped: [169, 139, 220],
    paused: [226, 160, 96],
    done: [64, 200, 150],
  };
  let mxPhase = 0;
  let mxSwell = 0; // ring strength, eased between states
  let mxLast = 0;
  const reducedMotion = () => {
    try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; }
  };
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${Math.max(0, Math.min(1, a)).toFixed(3)})`;

  function drawMatrix(nowMs) {
    const c = matrixCanvas;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const dpr = c._dpr || 1;
    const t = nowMs / 1000;
    const dt = mxLast ? Math.min(0.05, t - mxLast) : 0.016;
    mxLast = t;
    const state = pillEl?.dataset.state || "working";
    const col = MX_PALETTE[state] || MX_PALETTE.working;
    const flowing = state === "working" || state === "stopped";
    mxSwell += ((flowing ? 1 : 0) - mxSwell) * Math.min(1, dt * 5);
    mxPhase = (mxPhase + dt * 0.55) % 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, MX.W, MX.H);
    const cx = MX.W / 2, cy = MX.H / 2;
    if (mxSwell > 0.01) {
      const f = mxPhase;
      ctx.beginPath();
      ctx.arc(cx, cy, 3 + f * 3.6, 0, Math.PI * 2);
      ctx.lineWidth = 1;
      ctx.strokeStyle = rgba(col, (1 - f) * 0.5 * mxSwell);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(cx, cy, 2.6, 0, Math.PI * 2);
    ctx.fillStyle = rgba(col, 1);
    ctx.fill();
  }

  function startMatrix() {
    if (matrixRaf || !matrixCanvas) return;
    const tick = (ts) => {
      matrixRaf = 0;
      if (!matrixCanvas || !overlayHost || overlayHost.style.display === "none") return;
      drawMatrix(ts);
      const state = pillEl?.dataset.state || "working";
      const settled = state !== "working" && state !== "stopped" && mxSwell < 0.01;
      if (!reducedMotion() && !settled) matrixRaf = requestAnimationFrame(tick);
    };
    matrixRaf = requestAnimationFrame(tick);
  }

  const BLOCKED_EVENTS = [
    "pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick",
    "wheel", "keydown", "keyup", "beforeinput", "input", "submit",
  ];

  function inputBlocker(event) {
    if (!takeoverActive) return;
    // Instant "Take over with Esc": pressing Escape while Agate controls the tab
    // immediately hands control back to the user with zero friction!
    if (event.type === "keydown" && event.isTrusted && event.key === "Escape") {
      event.stopImmediatePropagation();
      event.preventDefault();
      removeOverlay();
      try {
        chrome.runtime.sendMessage({ type: "OVERLAY_STOP", reason: "USER_TAKEOVER" }, () => {
          void chrome.runtime.lastError;
        });
      } catch {
        /* ignore */
      }
      return;
    }
    if (!blockInput) return;
    if (!event.isTrusted) return;
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    if (path.some((n) => n && (n.id === "__ua_ext_overlay" || n.id === "__ua_ext_highlights"))) return;
    event.stopImmediatePropagation();
    event.preventDefault();
  }
  for (const type of BLOCKED_EVENTS) window.addEventListener(type, inputBlocker, true);

  function labelFor(el) {
    const by = el.getAttribute?.("aria-labelledby");
    if (by) {
      const txt = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText ?? "").join(" ");
      if (clean(txt)) return clean(txt).slice(0, 120);
    }
    const aria = clean(el.getAttribute?.("aria-label"));
    if (aria) return aria.slice(0, 120);
    if (el.labels?.length) {
      const txt = clean(el.labels[0].innerText);
      if (txt) return txt.slice(0, 120);
    }
    const ph = clean(el.getAttribute?.("placeholder"));
    if (ph) return ph.slice(0, 120);
    const wrap = el.closest?.("label");
    if (wrap && clean(wrap.innerText)) return clean(wrap.innerText).slice(0, 120);
    return clean(el.getAttribute?.("name")).slice(0, 120);
  }

  // A focusable container (a tabpanel, dialog or scroll region with tabindex="0") is collected, but it
  // does not stand for the controls inside it: Booking's calendar panel hid its month arrows that way.
  // Only a real control (a link, a button, an option, a small clickable card) does.
  const CONTAINER_ROLES = new Set([
    "tabpanel", "dialog", "alertdialog", "region", "group", "list", "listbox", "grid", "tree", "treegrid",
    "menu", "menubar", "toolbar", "tablist", "main", "article", "document", "application", "feed", "form",
    "navigation", "complementary", "banner", "contentinfo", "presentation", "none", "table", "rowgroup",
  ]);
  function standsForChildren(p) {
    const tag = p.tagName?.toLowerCase();
    if (tag === "a" || tag === "button" || tag === "summary") return true;
    const role = String(p.getAttribute?.("role") || "").toLowerCase();
    if (role) return !CONTAINER_ROLES.has(role);
    // No role, picked up for its tabindex or as a card: a container when it is large.
    const r = p.getBoundingClientRect();
    return r.height <= 200 && r.width <= (window.innerWidth || 1280) * 0.88;
  }
  function hasCapturedAncestor(el, seen) {
    let p = el.parentElement;
    let hops = 0;
    while (p && hops < 8) {
      if (seen.has(p) && standsForChildren(p)) return true;
      p = p.parentElement;
      hops += 1;
    }
    return false;
  }

  // Candidates are gathered from the whole page and only then pruned to what is on screen: a cap here
  // of a few hundred in page order hid everything below a long menu (Allrecipes: its review Sort
  // button, scrolled into view, never reached the agent). The observation keeps its own cap of 180.
  const MAX_COLLECT = 3000;
  function collectDeepInteractiveNodes() {
    const found = [];
    const seen = new Set();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;

    const visitRoot = (root, depth = 0) => {
      if (!root || depth > 5 || found.length >= MAX_COLLECT) return;

      // Pass 1: Semantic interactive elements (buttons, links, inputs, roles)
      let direct = [];
      try { direct = root.querySelectorAll(INTERACTIVE_SELECTOR); } catch { /* ignore */ }
      for (const el of direct) {
        if (found.length >= MAX_COLLECT) break;
        if (seen.has(el)) continue;
        if (el.id === "__ua_ext_overlay" || el.id === "__ua_ext_highlights") continue;
        if (el.closest?.("#__ua_ext_overlay") || el.closest?.("#__ua_ext_highlights")) continue;
        const tag = el.tagName?.toLowerCase();
        const isFormControl = tag === "input" || tag === "textarea" || tag === "select";
        // Skip duplicate nested spans/divs inside an already-captured button/link
        if (!isFormControl && hasCapturedAncestor(el, seen)) continue;
        seen.add(el);
        found.push(el);
      }

      // Pass 2: Pierce open Shadow DOMs + detect ONLY true top-level non-semantic clickable cards
      // (element introduces cursor:pointer itself & has no semantic child/ancestor)
      let all = [];
      try { all = root.querySelectorAll("*"); } catch { /* ignore */ }
      for (const el of all) {
        if (found.length >= MAX_COLLECT) break;
        if (el.id === "__ua_ext_overlay" || el.id === "__ua_ext_highlights") continue;
        if (el.shadowRoot) {
          visitRoot(el.shadowRoot, depth + 1);
        }
        // Same-origin frames (srcdoc, embedded editors, payment-less widgets): their controls are part
        // of the page for a person, so they are for the agent too. Cross-origin frames stay closed.
        if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
          let fd = null;
          try { fd = el.contentDocument; } catch { /* cross-origin */ }
          if (fd?.documentElement) visitRoot(fd, depth + 1);
        }
        if (seen.has(el) || hasCapturedAncestor(el, seen)) continue;
        const tag = el.tagName?.toLowerCase();
        if (tag !== "div" && tag !== "li" && tag !== "article") continue;
        const hasClickAttr = el.hasAttribute?.("onclick") || el.hasAttribute?.("data-action") || el.hasAttribute?.("data-choice");
        let isCardClickable = hasClickAttr;
        if (!isCardClickable) {
          // Only inspect compact leaf-like cards that might be non-semantic buttons (e.g. Copilot quiz options).
          // Cheap DOM/text checks first before getBoundingClientRect / getComputedStyle to avoid extra layout work.
          if (el.children.length > 4) continue;
          const rawTxt = clean(el.textContent || "");
          if (!rawTxt || rawTxt.length > 120) continue;
          if (el.querySelector?.("button, a[href], input, textarea, select, [role='button'], [role='radio']")) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 28 || r.height < 22 || r.width > vw * 0.88 || r.height > 200) continue;
          if (r.bottom < -40 || r.top > vh + 40) continue;
          const s = getComputedStyle(el);
          if (s.cursor !== "pointer") continue;
          // Exclude children merely inheriting cursor:pointer from a parent container
          const parentCursor = el.parentElement ? getComputedStyle(el.parentElement).cursor : "auto";
          if (parentCursor === "pointer") continue;
          isCardClickable = true;
        }
        if (isCardClickable) {
          seen.add(el);
          found.push(el);
        }
      }
    };
    visitRoot(document);
    return found;
  }

  // Case-insensitive search of the page's text (open shadow roots included). Returns each match with
  // the text around it, and scrolls the first match's element into view.
  // What a scroll moves. The window, when the page scrolls as a whole; otherwise the page's main
  // scrolling panel (Google Maps' side panel, where reviews load as it scrolls; web apps with a fixed
  // body). With an element: the nearest panel around it that scrolls.
  function canScrollY(el) {
    if (!el || el.scrollHeight <= el.clientHeight + 20) return false;
    const oy = getComputedStyle(el).overflowY;
    return oy === "auto" || oy === "scroll" || oy === "overlay";
  }
  function scrollTarget(fromEl, dy = 1) {
    for (let e = fromEl; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      if (canScrollY(e)) return e;
    }
    const se = document.scrollingElement || document.documentElement;
    // The window, if it can move that way by more than a sliver (Google Maps' window scrolls 4px; its
    // reviews panel is what moves).
    const room = dy < 0 ? window.scrollY : se.scrollHeight - (window.innerHeight || 0) - window.scrollY;
    if (room > 40 && getComputedStyle(document.body).overflowY !== "hidden" && getComputedStyle(document.documentElement).overflowY !== "hidden") return null;
    let best = null;
    let bestArea = 0;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    for (const el of document.querySelectorAll("div, main, section, article, ul, ol")) {
      if (el.clientHeight < 120 || el.scrollHeight <= el.clientHeight + 20) continue;
      const r = el.getBoundingClientRect();
      const w = Math.min(r.right, vw) - Math.max(r.left, 0);
      const h = Math.min(r.bottom, vh) - Math.max(r.top, 0);
      if (w <= 0 || h <= 0 || w * h <= bestArea || !canScrollY(el)) continue;
      best = el;
      bestArea = w * h;
    }
    return best;
  }
  // Scroll by dy (and dx) the window or panel; returns where it is now and whether it moved.
  function scrollPageBy(dy, dx = 0, fromEl = null, smooth = false) {
    const el = scrollTarget(fromEl, dy);
    const before = el ? el.scrollTop : window.scrollY;
    const opts = { left: dx, top: dy, behavior: smooth ? "smooth" : "instant" };
    if (el) el.scrollBy(opts);
    else window.scrollBy(opts);
    return { el, before, now: () => (el ? el.scrollTop : window.scrollY) };
  }

  function findOnPage(query, max = 5) {
    const q = query.toLowerCase();
    // A match in a closed menu or dialog (display:none, 0x0) can't be scrolled to: it is listed after
    // the visible ones, marked hidden, and the page scrolls to the first match that shows.
    const shown = (el) => {
      try {
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      } catch {
        return false;
      }
    };
    const found = [];
    let total = 0;
    let scanned = 0;
    const roots = [document.body || document.documentElement];
    for (let i = 0; i < roots.length && i < 50; i++) {
      for (const el of roots[i].querySelectorAll("*")) if (el.shadowRoot) roots.push(el.shadowRoot);
    }
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => {
          const p = n.parentElement;
          if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName) || p.closest?.("#__ua_ext_overlay, #__ua_ext_highlights")) return NodeFilter.FILTER_REJECT;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      // Text of whole blocks, so a match split over <b>…</b> pieces is still one string.
      const blocks = new Map();
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const block = n.parentElement.closest("p, li, td, th, dd, dt, h1, h2, h3, h4, h5, h6, article, section, blockquote, figcaption, label, button, a, div") || n.parentElement;
        if (!blocks.has(block)) blocks.set(block, []);
        blocks.get(block).push(n);
      }
      for (const [block, nodes] of blocks) {
        const text = clean(nodes.map((n) => n.nodeValue).join(" "));
        scanned += text.length;
        const lower = text.toLowerCase();
        let at = lower.indexOf(q);
        while (at >= 0) {
          total += 1;
          if (found.length < 60) {
            const s = Math.max(0, at - 220);
            found.push({ text: text.slice(s, at + q.length + 380), block });
          }
          at = lower.indexOf(q, at + q.length);
        }
      }
    }
    for (const f of found) f.visible = shown(f.block);
    const ordered = [...found.filter((f) => f.visible), ...found.filter((f) => !f.visible)].slice(0, max);
    const matches = ordered.map((f) => (f.visible ? f.text : `(hidden: in a closed menu, tab or dialog) ${f.text}`));
    const target = ordered.find((f) => f.visible)?.block;
    if (target) {
      try { target.scrollIntoView({ block: "center", behavior: "instant" }); } catch { /* detached */ }
    }
    return { matches, total, scanned, scrolled: Boolean(target) };
  }

  // The page text a decision sees. At the top of the page: its first maxLen characters. Scrolled
  // down: the page's opening lines (title, headline) plus the text from the current view onward, so
  // scrolling (or page.find) shows the model the part of a long page it moved to.
  function extractDeepText(maxLen = 4000) {
    // Results some sites draw as images (Wolfram|Alpha, charts, formula renders) carry their text in
    // alt: without it the model sees an answer page with no answer on it.
    const alts = imageAltText(1300);
    const dates = shadowDates();
    const rows = splitTableRows(2400);
    const extras = `${alts ? `\n[Image text: ${alts}]` : ""}${dates ? `\n[Dates: ${dates}]` : ""}${rows ? `\n[Table rows (halves joined):\n${rows}]` : ""}`;
    const budget = Math.max(1200, maxLen - extras.length);
    const withAlts = (s) => `${s}${extras}`;
    const top = extractDeepTextFromTop(budget);
    let sy = window.scrollY || document.scrollingElement?.scrollTop || 0;
    let topEdge = 0;
    if (sy < 200 && top.length >= budget) {
      // A page that scrolls in a panel (Google Maps' side panel, web apps): its position is the view.
      const panel = scrollTarget(null);
      if (panel && panel.scrollTop >= 200) {
        sy = panel.scrollTop;
        topEdge = panel.getBoundingClientRect().top;
      }
    }
    if (sy < 200 || top.length < budget) return withAlts(top);
    const here = textFromView(budget - 320, topEdge);
    if (!here) return withAlts(top);
    return withAlts(`${top.slice(0, 250)}\n[… scrolled ${Math.round(sy)}px down; text from the current view:]\n${here}`.slice(0, budget));
  }

  // Alt text of content images that say something (digits, or several words), not icons or logos.
  function imageAltText(maxLen) {
    const out = [];
    let total = 0;
    const seen = new Set();
    for (const img of document.querySelectorAll("img[alt]")) {
      if (total >= maxLen) break;
      const alt = clean(img.getAttribute("alt") || "");
      if (alt.length < 4 || seen.has(alt) || !(/\d/.test(alt) || alt.split(/\s+/).length >= 4)) continue;
      const r = img.getBoundingClientRect();
      if (r.width < 24 || r.height < 10 || img.closest("a, button, nav, header, footer")) continue;
      seen.add(alt);
      // One image can hold a whole comparison (Wolfram|Alpha: three burgers' calories in one pod);
      // 200 characters cut the third one off.
      out.push(alt.slice(0, 600));
      total += Math.min(alt.length, 600) + 3;
    }
    return out.join(" | ").slice(0, maxLen);
  }

  // A name for a button that has none: its icon's title or a plus/minus/close hint in its class or
  // test id, and for a stepper (two unnamed buttons around a number) "Decrease"/"Increase" with the
  // row's label and current value: "Increase Adults (now 2)".
  function iconButtonName(el) {
    const tag = el.tagName?.toLowerCase();
    if (tag !== "button" && el.getAttribute?.("role") !== "button") return "";
    const svgTitle = clean(el.querySelector?.("svg title")?.textContent || "");
    const cls = typeof el.className === "string" ? el.className : el.className?.baseVal || "";
    const hint = `${cls} ${el.getAttribute("data-testid") || ""} ${el.getAttribute("data-action") || ""} ${el.getAttribute("name") || ""} ${svgTitle}`.toLowerCase();
    let kind = /\b(?:plus|increase|increment)\b|-plus|plus-|increase/.test(hint) ? "Increase" : /\b(?:minus|decrease|decrement|subtract)\b|-minus|minus-|decrease/.test(hint) ? "Decrease" : "";
    const unnamed = (b) => !clean(b.innerText || "") && !b.getAttribute("aria-label") && !b.getAttribute("title") && !b.getAttribute("aria-labelledby");
    // The stepper row: the nearest ancestor holding exactly two buttons, both unnamed, around a single
    // number and little else ("2"). Carousels, pagers and toolbars do not qualify.
    let row = el.parentElement;
    for (let hops = 0; row && hops < 3; hops++, row = row.parentElement) {
      const btns = row.querySelectorAll("button, [role='button']");
      // A stepper row holds a number and little else; anything with more text (checked without a
      // layout) is not one, and its ancestors only hold more.
      if (btns.length > 2 || (row.textContent || "").length > 200) {
        row = null;
        break;
      }
      const t = clean(row.innerText || "");
      if (btns.length === 2 && [...btns].every(unnamed) && t.length <= 12 && (t.match(/-?\d+/g) || []).length === 1) break;
    }
    if (row && row.querySelectorAll("button, [role='button']").length === 2) {
      const btns = [...row.querySelectorAll("button, [role='button']")];
      if (!kind) kind = btns[0] === el ? "Decrease" : "Increase";
      const value = (clean(row.innerText).match(/-?\d+/) || [""])[0];
      // The row's label: text of the stepper's surroundings without its number ("Adults").
      let ctx = "";
      for (let a = row, hops = 0; a && hops < 3 && !ctx; a = a.parentElement, hops++) {
        ctx = clean(a.innerText || "").replace(/-?\d+/g, " ").replace(/[+−–-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
      }
      return `${kind}${ctx ? ` ${ctx}` : ""}${value ? ` (now ${value})` : ""}`.trim();
    }
    // Not a stepper: only the icon's own title names it.
    return svgTitle.length >= 2 ? svgTitle.slice(0, 60) : "";
  }

  // Dates drawn inside a shadow root (GitHub's <relative-time>): innerText skips them, so a release
  // page reads "released this v45.6.1" with no date. Each one with the text just before it.
  function shadowDates(maxLen = 420) {
    const out = [];
    let total = 0;
    for (const el of document.querySelectorAll("relative-time, time-ago, local-time")) {
      if (out.length >= 8 || total >= maxLen) break;
      if (!el.shadowRoot || !el.getClientRects().length) continue;
      const shown = clean(el.shadowRoot.textContent || "");
      const when = clean(el.getAttribute("title") || el.getAttribute("datetime") || "");
      if (!shown && !when) continue;
      const before = clean(el.parentElement?.innerText || "").slice(0, 70);
      const item = `${before ? `${before} ` : ""}${shown}${when && when !== shown ? ` (${when})` : ""}`.slice(0, 140);
      out.push(item);
      total += item.length + 3;
    }
    return out.join(" | ").slice(0, maxLen);
  }

  // A table a site draws as two halves side by side (ESPN's box score: names left, stats right) reads
  // as all the names and then all the numbers, so whose 8 assists those are is lost. Rows of the two
  // halves at the same height are joined into one line.
  function splitTableRows(maxLen = 2400) {
    const tables = [...document.querySelectorAll("table")].filter((t) => t.rows.length >= 3 && t.getClientRects().length);
    if (tables.length < 2) return "";
    const out = [];
    let total = 0;
    const used = new Set();
    for (const left of tables) {
      if (used.has(left) || total >= maxLen) continue;
      const lr = left.getBoundingClientRect();
      const right = tables.find((t) => {
        if (t === left || used.has(t) || t.rows.length !== left.rows.length) return false;
        const r = t.getBoundingClientRect();
        return Math.abs(r.top - lr.top) < 4 && r.left >= lr.right - 4 && r.left - lr.right < 40;
      });
      if (!right) continue;
      used.add(left);
      used.add(right);
      for (let i = 0; i < left.rows.length && total < maxLen; i++) {
        const a = clean(left.rows[i].innerText || "");
        const b = clean(right.rows[i].innerText || "");
        if (!a && !b) continue;
        const line = b ? `${a} | ${b}` : a;
        out.push(line);
        total += line.length + 1;
      }
    }
    return out.join("\n").slice(0, maxLen);
  }

  function textFromView(maxLen, topEdge = 0) {
    const body = document.body;
    if (!body) return "";
    const out = [];
    let total = 0;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        const p = n.parentElement;
        if (!p || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName) || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let started = false;
    const rendered = new Map();
    const isRendered = (p) => {
      if (!rendered.has(p)) rendered.set(p, p.getClientRects().length > 0 && getComputedStyle(p).visibility !== "hidden");
      return rendered.get(p);
    };
    // A sticky or fixed header is always "in view": starting there would replay the page from its top
    // (Allrecipes, scrolled to the reviews, read as its title and description again).
    const pinned = new Map();
    const isPinned = (el) => {
      const chain = [];
      let hit = false;
      for (let e = el, i = 0; e && e !== body && i < 25; e = e.parentElement, i++) {
        if (pinned.has(e)) {
          hit = pinned.get(e);
          break;
        }
        chain.push(e);
        const pos = getComputedStyle(e).position;
        if (pos === "fixed" || pos === "sticky") {
          hit = true;
          break;
        }
      }
      for (const e of chain) pinned.set(e, hit);
      return hit;
    };
    for (let n = walker.nextNode(); n && total < maxLen; n = walker.nextNode()) {
      const p = n.parentElement;
      if (p.closest?.("#__ua_ext_overlay, #__ua_ext_highlights") || !isRendered(p)) continue;
      if (!started) {
        // The first text at or below the top of the view, in the page's own flow.
        if (p.getBoundingClientRect().bottom < topEdge || isPinned(p)) continue;
        started = true;
      }
      const t = clean(n.nodeValue);
      if (!t) continue;
      out.push(t);
      total += t.length + 1;
    }
    return out.join(" ").slice(0, maxLen);
  }

  function extractDeepTextFromTop(maxLen = 4000) {
    const parts = [];
    let total = 0;
    const walk = (root, depth = 0) => {
      if (!root || depth > 6 || total >= maxLen) return;
      const bodyTxt = clean(root.innerText || "");
      if (bodyTxt && depth === 0) {
        parts.push(bodyTxt);
        total += bodyTxt.length;
      }
      let all = [];
      try { all = root.querySelectorAll("*"); } catch { /* ignore */ }
      for (const el of all) {
        if (total >= maxLen) break;
        if (el.id === "__ua_ext_overlay" || el.id === "__ua_ext_highlights") continue;
        if (el.shadowRoot) {
          const st = clean(el.shadowRoot.textContent || "");
          if (st) {
            parts.push(st);
            total += st.length;
          }
          walk(el.shadowRoot, depth + 1);
        }
      }
    };
    walk(document.body || document.documentElement, 0);
    return parts.join(" ").slice(0, maxLen);
  }

  function elementFromPointDeep(x, y) {
    let el = document.elementFromPoint(x, y);
    let depth = 0;
    while (el && el.shadowRoot && depth < 8) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
      depth += 1;
    }
    return el;
  }

  // Password, card and one-time-code fields: their values are never shown to a model, and Agate
  // never types into password or card fields (the user does).
  const SECRET_TOKEN = (t) => t.startsWith("cc-") || t === "one-time-code" || t === "current-password" || t === "new-password";
  const SECRET_FIELD_WORDS =
    /passw|passcode|secret|\btoken\b|\b(api|private|access|signing|auth|ssh|webhook|encryption) ?key\b|\b(security|verification|recovery|backup) ?code\b|card ?(number|num|no)\b|\b(pwd|otp|totp|2fa|mfa|pin|cvv|cvc|ssn)\b/i;

  let _secretObsCache = null;
  function isSecretField(el) {
    if (!el || el.tagName !== "INPUT") return false;
    if (_secretObsCache?.has(el)) return _secretObsCache.get(el);
    const res = isSecretFieldFast(el, null, null);
    if (_secretObsCache) _secretObsCache.set(el, res);
    return res;
  }
  function isSecretFieldFast(el, computedStyle, knownLabel) {
    if (!el || el.tagName !== "INPUT") return false;
    const t = String(el.type || "").toLowerCase();
    if (t === "password") return true;
    // OpenCode field-value.ts parity: catch CSS-masked inputs (-webkit-text-security),
    // split 1-char OTP boxes (maxLength === 1), camelCase apiKey/authToken, and "Show password" toggles.
    try {
      const ws = (computedStyle || getComputedStyle(el)).webkitTextSecurity;
      if (ws && ws !== "none") return true;
    } catch { /* ignore */ }
    if (el.maxLength === 1 && /^(text|tel|number)$/.test(t)) return true;
    if (String(el.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/).some(SECRET_TOKEN)) return true;
    const parent = el.parentElement;
    const own = parent && parent.querySelectorAll("input, textarea, [contenteditable]").length === 1;
    const toggles = own
      ? Array.from(parent.querySelectorAll('button, [role="button"]'), (b) => b.getAttribute("aria-label") || b.textContent || "")
      : [];
    const hints = [el.id, el.getAttribute("name"), el.getAttribute("placeholder"), el.getAttribute("aria-label"), knownLabel ?? labelFor(el), ...toggles];
    return hints.some((raw) => {
      if (!raw) return false;
      const norm = String(raw)
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/[\W_]+/g, " ")
        .toLowerCase();
      return SECRET_FIELD_WORDS.test(norm);
    });
  }
  function isPrivateInput(el) {
    if (!el || el.tagName !== "INPUT") return false;
    if (String(el.type).toLowerCase() === "password") return true;
    const fill = String(el.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
    if (fill.some((t) => t.startsWith("cc-") || t === "current-password" || t === "new-password")) return true;
    const meta = `${el.getAttribute("name") || ""} ${el.id || ""} ${labelFor(el) || ""}`.toLowerCase();
    return /\b(card\s*number|cc-?(?:number|csc|exp)|cvv|cvc|security code|credit\s*card)\b/i.test(meta);
  }

  // What a click at (x, y) would land on instead of el, described for the model ("div#cookie
  // "We use cookies…""); "" when the click reaches el. Looks into shadow roots (the page answers
  // with the outermost host), and a click on the element's own label reaches the element.
  function coverAt(el, x, y) {
    // A hidden page (Agate's background window) still hit-tests; a minimized one has no viewport.
    if (el.ownerDocument !== document || innerWidth < 120 || innerHeight < 120) return "";
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return "outside the view";
    let hit = document.elementFromPoint(x, y);
    if (!hit) return "outside the view";
    while (hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    const inside = (outer, inner) => {
      for (let n = inner; n; n = n.parentNode || n.host) if (n === outer) return true;
      return false;
    };
    if (inside(el, hit) || inside(hit, el)) return "";
    if (hit.closest?.("#__ua_ext_overlay, #__ua_ext_highlights")) return "";
    const labels = el.labels ? [...el.labels] : [];
    if (labels.some((l) => inside(l, hit))) {
      const control = hit.closest?.("a[href], button, input, select, textarea, [role=button], [role=link]");
      if (!control || control === el || !labels.some((l) => inside(l, control))) return "";
    }
    const text = clean(hit.innerText || hit.getAttribute?.("aria-label") || "").slice(0, 80);
    const name = hit.tagName.toLowerCase() + (hit.id ? `#${hit.id}` : "");
    return text ? `${name} "${text}"` : name;
  }
  // The element's middle once nothing covers it: a bar that slides away as the page scrolls gets
  // about half a second. Returns the point and what still covers it, if anything.
  async function aimAt(el, rectFn = (e) => e.getBoundingClientRect()) {
    let r = rectFn(el);
    let x = r.left + r.width / 2;
    let y = r.top + r.height / 2;
    let cover = coverAt(el, x, y);
    // Wall-clock deadline: a hidden page's timers can be slowed to one a second.
    const until = Date.now() + 600;
    for (let i = 0; cover && Date.now() < until; i++) {
      await sleep(120);
      if (cover === "outside the view" || i === 0) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      r = rectFn(el);
      x = r.left + r.width / 2;
      y = r.top + r.height / 2;
      cover = coverAt(el, x, y);
    }
    return { x, y, cover };
  }
  // A form often turns on its next button a moment after the step before. In Agate's background
  // window the page's own timers run at most once a second, so give it 2.5 s.
  async function stillDisabled(el) {
    const until = Date.now() + 2500;
    while (el.matches?.(":disabled") && Date.now() < until) await sleep(100);
    return Boolean(el.matches?.(":disabled"));
  }
  const DISABLED_ERROR = "That element is disabled, so clicking it does nothing. The page may want something chosen or filled in first: look again.";

  // An element's box in this page's coordinates, also for elements inside same-origin frames.
  function rectOf(el) {
    const r = el.getBoundingClientRect();
    let doc = el.ownerDocument;
    if (!doc || doc === document) return r;
    let x = r.left;
    let y = r.top;
    try {
      while (doc && doc !== document) {
        const fe = doc.defaultView?.frameElement;
        if (!fe) break;
        const fr = fe.getBoundingClientRect();
        x += fr.left + (fe.clientLeft || 0);
        y += fr.top + (fe.clientTop || 0);
        doc = fe.ownerDocument;
      }
    } catch { /* cross-origin parent */ }
    return { left: x, top: y, right: x + r.width, bottom: y + r.height, width: r.width, height: r.height, x, y };
  }

  // OpenCode refs.ts pattern: stable monotonic refs per document so existing elements keep their
  // @eN ref across DOM mutations (modals, toasts, lazy rows) instead of shifting under the agent.
  let stableRefByEl = new WeakMap();
  let nextRefSeq = 0;
  let refDocOriginPath = "";

  function scopeContextFor(el, ownLabel) {
    const scope = el.closest?.('dialog[open], [role="dialog"], [role="alertdialog"], tr, [role="row"], li, [role="listitem"], article, form, [role="region"]');
    if (!scope || scope === el) return { context: "", inDialog: false };
    const inDialog = Boolean(el.closest?.('dialog[open], [role="dialog"], [role="alertdialog"], [role="alert"]'));
    let label = clean(scope.getAttribute?.("aria-label") || scope.getAttribute?.("title") || "");
    if (!label) {
      const h = scope.querySelector?.("h1, h2, h3, h4, th, [role='heading'], legend, strong");
      if (h && !h.contains(el)) label = clean(h.innerText || h.textContent || "");
    }
    if (!label && (scope.tagName === "TR" || scope.getAttribute?.("role") === "row")) {
      const firstCell = scope.querySelector?.("td, th, [role='cell'], [role='gridcell']");
      if (firstCell && !firstCell.contains(el)) label = clean(firstCell.innerText || "");
    }
    label = label.slice(0, 48);
    if (!label || (ownLabel && label.toLowerCase() === ownLabel.toLowerCase())) return { context: "", inDialog };
    return { context: label, inDialog };
  }

  function observePage(opts = {}) {
    const docKey = `${location.origin}${location.pathname}`;
    if (refDocOriginPath && refDocOriginPath !== docKey) {
      stableRefByEl = new WeakMap();
      nextRefSeq = 0;
      elementMap = new Map();
      elementMetaMap = new Map();
    } else {
      for (const [k, node] of elementMap.entries()) {
        if (!node || !node.isConnected) {
          elementMap.delete(k);
          elementMetaMap.delete(k);
        }
      }
      if (elementMap.size > 4000) {
        elementMap = new Map();
        elementMetaMap = new Map();
      }
    }
    refDocOriginPath = docKey;
    observedUrl = location.href;
    _secretObsCache = new WeakMap();
    const elements = [];
    const nodes = collectDeepInteractiveNodes();
    let idx = 0;
    let offscreenFields = 0;

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    // Agate's own window is minimized: the page then has a 0x0 (or sliver) viewport, layout squeezes
    // and controls land at negative x. "On screen" means nothing there, so don't prune by viewport.
    const degenerateViewport = (window.innerWidth || 0) < 120 || (window.innerHeight || 0) < 120;

    for (const el of nodes) {
      if (idx >= 180) break;
      if (el.closest?.("#__ua_ext_overlay") || el.closest?.("#__ua_ext_highlights")) continue;
      const tag = el.tagName.toLowerCase();
      const type = clean(el.getAttribute("type")).toLowerCase();
      const role = clean(el.getAttribute("role")).toLowerCase();
      const isFileInput = tag === "input" && type === "file";
      const r = rectOf(el);
      const s = getComputedStyle(el);
      // GitHub & modern web apps visually hide <input type="file"> (opacity:0, 0x0, or display:none paired with a dropzone label).
      // Keep non-disabled file inputs indexed so page.upload / browser_upload can attach files directly without OS pickers.
      if (isFileInput) {
        if (el.disabled || el.closest?.("template")) continue;
      } else if (r.width <= 1 || r.height <= 1 || s.display === "none" || s.visibility === "hidden" || s.opacity === "0") {
        // A styled checkbox or radio: the real input is invisible (opacity 0, 1px) and its label,
        // with a drawn box, is what people click. Keep it while that label shows.
        const lab = (type === "checkbox" || type === "radio") && s.display !== "none" && !el.disabled ? el.labels?.[0] : null;
        const lr = lab ? lab.getBoundingClientRect() : null;
        if (!lr || lr.width <= 1 || lr.height <= 1) continue;
      }

      const isBtnInput = tag === "input" && ["submit", "button", "reset"].includes(type);
      const isRichControl =
        el.isContentEditable ||
        ["textbox", "combobox", "checkbox", "switch", "listbox", "radio", "searchbox"].includes(role);
      const rawBtnText = clean(el.innerText || el.textContent || (isBtnInput ? el.value : "") || el.getAttribute("aria-label"));
      const isFormSubmit =
        (isBtnInput && type === "submit") ||
        (tag === "button" &&
          (type === "submit" || Boolean(el.closest?.("form"))) &&
          /\b(create|submit|save|post|publish|file|open\s+issue|send)\b/i.test(rawBtnText));
      const isField = (tag === "input" && !isBtnInput) || tag === "textarea" || tag === "select" || isRichControl || isFormSubmit;

      // Viewport pruning: skip off-screen non-form clutter (keeps multi-field forms, issue templates, checkboxes, file inputs & submit buttons!)
      const inViewport = r.bottom >= -120 && r.top <= vh + 120 && r.right >= -20 && r.left <= vw + 20;
      if (!inViewport && !isField && !degenerateViewport && !opts.includeOffscreen) continue;
      // Off-screen form fields are kept (long forms), but not so many that they push out what is shown.
      if (!inViewport && isField && !degenerateViewport && !opts.includeOffscreen && ++offscreenFields > 60) continue;

      const isTextControl = (tag === "input" && !isBtnInput) || tag === "textarea" || tag === "select" || el.isContentEditable;
      const text = isTextControl ? "" : rawBtnText;
      let lbl = labelFor(el) || (isFileInput ? "Attach file" : "");
      const ph = clean(el.getAttribute("placeholder")) || null;
      // An icon-only button (Booking's guest steppers: an SVG "+" with no text or label) is named from
      // its context, or the model could never change the number of adults or rooms.
      if (!isField && !text && !lbl && !ph && !el.getAttribute("title")) {
        lbl = iconButtonName(el);
        if (!lbl) continue; // an empty wrapper with nothing to say
      }

      idx += 1;
      let id = stableRefByEl.get(el);
      if (!id) {
        nextRefSeq += 1;
        id = `e${nextRefSeq}`;
        stableRefByEl.set(el, id);
      }
      elementMap.set(id, el);
      elementMetaMap.set(id, { label: lbl, text: text.slice(0, 120), placeholder: ph || "", name: clean(el.getAttribute("name")) });

      const scopeInfo = scopeContextFor(el, lbl || text);
      const expandedAttr = el.getAttribute("aria-expanded");
      const checkedState =
        type === "checkbox" || type === "radio"
          ? Boolean(el.checked)
          : role === "checkbox" || role === "switch" || role === "radio"
            ? el.getAttribute("aria-checked") === "true"
            : null;
      _secretObsCache.set(el, isSecretFieldFast(el, s, lbl));
      const controlValue = isFileInput
        ? Array.from(el.files || []).map((f) => f.name).join(", ").slice(0, 140)
        : "value" in el
          ? isSecretField(el)
            ? el.value ? "••••" : ""
            : String(el.value ?? "").slice(0, 140)
          : el.isContentEditable
            ? clean(el.innerText || el.textContent || "").slice(0, 140)
            : null;

      elements.push({
        id,
        ref: `@${id}`,
        tag,
        type: type || (el.isContentEditable ? "contenteditable" : null),
        role: role || (s.cursor === "pointer" && tag === "div" ? "button" : null),
        name: clean(el.getAttribute("name")) || null,
        label: lbl,
        text: text.slice(0, 140),
        value: controlValue,
        placeholder: ph,
        href: tag === "a" ? el.getAttribute("href") : null,
        checked: checkedState,
        ...(expandedAttr === "true" || expandedAttr === "false" ? { expanded: expandedAttr === "true" } : {}),
        ...(el.getAttribute("aria-selected") === "true" ? { selected: true } : {}),
        ...(el.getAttribute("aria-pressed") === "true" ? { pressed: true } : {}),
        ...(el.getAttribute("aria-invalid") === "true" ? { invalid: true } : {}),
        ...(scopeInfo.context ? { context: scopeInfo.context } : {}),
        ...(scopeInfo.inDialog ? { inDialog: true } : {}),
        required: Boolean(el.required) || el.getAttribute("aria-required") === "true",
        sensitive: isSecretField(el),
        disabled: Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true",
        readonly: Boolean(el.readOnly),
        options:
          tag === "select"
            ? Array.from(el.options || []).map((o) => ({ value: o.value, text: clean(o.text).slice(0, 80) }))
            : null,
        rect: {
          x: Math.round(r.left),
          y: Math.round(r.top),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
      });
    }

    const deepText = extractDeepText(4000);
    const handoff = detectPageHandoff(deepText, elements);

    return {
      url: location.href,
      title: document.title,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY), height: document.documentElement.scrollHeight },
      elements,
      text: deepText,
      ...(handoff ? { handoff } : {}),
    };
  }

  // A challenge the user has to deal with is on screen. Many sites keep an invisible reCAPTCHA or
  // Turnstile in their login/comment forms (Reddit, news sites): present, but nothing to solve.
  function visibleWidget(selector) {
    for (const el of document.querySelectorAll(selector)) {
      if (el.tagName === "INPUT" && el.type === "hidden") continue;
      if (!el.getClientRects().length) continue;
      const s = getComputedStyle(el);
      if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width >= 30 && r.height >= 30) return true;
    }
    return false;
  }

  function detectPageHandoff(pageText = "", elements = []) {
    const hay = `${document.title || ""}\n${pageText || ""}`.slice(0, 3000);
    const hasCfWidget =
      Boolean(document.querySelector("#challenge-running, #cf-challenge-running")) ||
      visibleWidget('iframe[src*="challenges.cloudflare.com"], .cf-turnstile');
    if (
      hasCfWidget ||
      /just a moment\.\.\.|checking your browser before accessing|verify you are human|attention required!\s*\|\s*cloudflare/i.test(hay)
    ) {
      return {
        required: true,
        kind: "cloudflare",
        reason: "Cloudflare / anti-bot verification detected — complete it manually, then resume.",
      };
    }
    const hasCaptchaWidget = visibleWidget(
      'iframe[src*="recaptcha"][src*="anchor"], iframe[src*="recaptcha"][src*="bframe"], iframe[src*="hcaptcha"], .g-recaptcha:not(.grecaptcha-badge), .h-captcha, [data-sitekey]:not(.grecaptcha-badge)',
    );
    // Other bot walls: Amazon's checkpoint and its "characters you see" page (AWS WAF), DataDome,
    // PerimeterX "Press & Hold", Arkose, Google's "unusual traffic". Their phrases count only on a short
    // page, so an article that talks about CAPTCHAs is not a wall.
    const hasWallWidget = visibleWidget(
      '#captcha-container, awswaf-captcha, [id^="px-captcha"], iframe[src*="captcha-delivery.com"], iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], form[action*="validateCaptcha"]',
    );
    const shortPage = String(pageText || "").length < 1800;
    const wallText =
      shortPage &&
      (/\b(i am human|confirm (?:that )?you(?:'re| are) (?:a )?human|are you a (?:robot|human)|click the button below to continue shopping|enter the characters you see|type the characters you see|press (?:&|and) hold|our systems have detected unusual traffic|unusual traffic from your computer network|sorry, we just need to make sure you'?re not a robot)\b/i.test(hay) ||
        (/\/checkpoint\b|\/errors\/validatecaptcha|\/sorry\/index/i.test(location.pathname) && /\b(human|robot|captcha|verif)/i.test(hay)));
    if (hasCaptchaWidget || hasWallWidget || wallText || /\b(i'?m not a robot|complete the captcha|solve the puzzle to verify)\b/i.test(hay)) {
      return {
        required: true,
        kind: "captcha",
        reason: "CAPTCHA challenge detected — solve it manually, then resume.",
      };
    }
    const hasOtp = (elements || []).some((el) =>
      /\b(one-time-code|2fa|totp|otp|verification code|authenticator code)\b/i.test(
        `${el.name || ""} ${el.label || ""} ${el.placeholder || ""}`,
      ),
    );
    if (hasOtp || /\b(two-factor authentication|enter the 6-digit code|use your passkey)\b/i.test(hay)) {
      return {
        required: true,
        kind: "2fa",
        reason: "2FA / passkey verification detected — complete verification manually, then resume.",
      };
    }
    return null;
  }

  // Page furniture that is never the content: menus, sidebars, footers, table-of-contents and language
  // toggles, cookie/newsletter boxes, "was this helpful" widgets. Their text blocks are cut out of the
  // region's innerText (which keeps line breaks and table columns), as whole lines only.
  const BOILERPLATE_SELECTOR = [
    "nav", "aside", "footer", "[role='navigation']", "[role='complementary']", "[role='contentinfo']", "[role='search']",
    "body > header", "[role='banner']", "[aria-label*='breadcrumb' i]",
    ".mw-editsection", ".mw-jump-link", "#toc", ".toc", ".vector-toc", ".vector-page-toolbar", ".vector-menu", "#p-lang-btn", ".vector-page-titlebar-toc",
    "[class*='cookie' i]", "[id*='cookie' i]", "[id*='consent' i]", "[class*='newsletter' i]", "[class*='social-share' i]", "[class*='share-buttons' i]",
    "[class*='feedback' i]", "[class*='skip-link' i]", ".sr-only", ".visually-hidden",
  ].join(", ");
  function stripBoilerplate(region, text) {
    if (!text || !region?.querySelectorAll) return text;
    let out = text;
    let blocks = [];
    try { blocks = Array.from(region.querySelectorAll(BOILERPLATE_SELECTOR)); } catch { return text; }
    const total = text.length;
    for (const el of blocks) {
      // Outermost matches only, and never something that holds most of the region (a page-wide layout wrapper).
      if (el.parentElement?.closest?.(BOILERPLATE_SELECTOR) && region.contains(el.parentElement.closest(BOILERPLATE_SELECTOR))) continue;
      let blk = "";
      try { blk = String(el.innerText || "").trim(); } catch { continue; }
      if (!blk || blk.length > total * 0.5) continue;
      let from = 0;
      while (from <= out.length) {
        const i = out.indexOf(blk, from);
        if (i < 0) break;
        const before = i === 0 || out[i - 1] === "\n";
        const after = i + blk.length === out.length || out[i + blk.length] === "\n";
        if (before && after) { out = out.slice(0, i) + out.slice(i + blk.length); break; }
        from = i + 1;
      }
    }
    // Lines that are only a control's label ("Copy", "Was this page helpful? Yes No") carry no content.
    out = out
      .split("\n")
      .filter((line) => !CHROME_LINE.test(line.trim()))
      .join("\n");
    return out.replace(/\n{3,}/g, "\n\n");
  }
  const CHROME_LINE = /^(copy|copy to clipboard|copied!?|share|print|edit|edit this page|skip to (main )?content|toggle (the )?table of contents|was this (page|article|answer) helpful( to you)?\??( yes no)?|yes no|filter sidebar( clear filter input)?)$/i;

  // The page's main content: <main>/[role=main], or its one <article>. Several <article>s are cards
  // (a product grid, a blog index, a feed): taking the first would read one card as the whole page.
  function primaryRegion(root) {
    const main = root.querySelector?.("main, [role='main']");
    if (main) return main;
    const articles = root.querySelectorAll?.("article") || [];
    if (articles.length === 1) return articles[0];
    return null;
  }

  function extractFullUnrestrictedText(maxChars = 16000) {
    // Unrestricted page text extraction: reads visible DOM + open Shadow DOM + same-origin <iframe>
    // content directly from the node tree, unaffected by CSS `user-select: none`, `oncopy`, or `contextmenu` blockers.
    const parts = [];
    let total = 0;
    const seenRoots = new Set();

    const pushChunk = (raw) => {
      if (total >= maxChars) return;
      // Lines of only (non-breaking / zero-width) spaces are layout, not text.
      const t = String(raw || "").replace(/[ \t ​  ]+\n/g, "\n").replace(/\n[ \t ​  ]+(?=\n)/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
      if (!t) return;
      parts.push(t);
      total += t.length + 2;
    };

    const collectRoot = (root, depth = 0) => {
      if (!root || depth > 5 || total >= maxChars || seenRoots.has(root)) return;
      seenRoots.add(root);

      const primary = primaryRegion(root) || root.body || root;
      const isShadow = typeof ShadowRoot !== "undefined" && primary instanceof ShadowRoot;
      if (isShadow) {
        // A shadow root has no innerText of its own: read each rendered child (innerText keeps line
        // breaks; closed dialogs and hidden panels are skipped), with the same cleanup as the page.
        for (const child of primary.children || []) {
          if (total >= maxChars) break;
          if (["STYLE", "SCRIPT", "TEMPLATE", "SLOT", "LINK"].includes(child.tagName)) continue;
          if (child.checkVisibility && !child.checkVisibility()) continue;
          let t = "";
          try { t = stripBoilerplate(child, String(child.innerText || "")).trim(); } catch { t = ""; }
          if (t && !parts.some((p) => p.includes(t))) pushChunk(t);
        }
      } else if (primary && primary.id !== "__ua_ext_overlay" && primary.id !== "__ua_ext_highlights") {
        // Clone-free text read: innerText respects visibility; fallback to TreeWalker textContent if CSS hides innerText
        let txt = "";
        try {
          txt = stripBoilerplate(primary, String(primary.innerText || "")).trim();
        } catch {
          txt = "";
        }
        if (!txt && typeof document.createTreeWalker === "function") {
          const buf = [];
          const tw = document.createTreeWalker(primary, NodeFilter.SHOW_TEXT);
          let n;
          while ((n = tw.nextNode()) && buf.length < 4000) {
            const p = n.parentElement;
            if (!p || p.closest?.("#__ua_ext_overlay, #__ua_ext_highlights, script, style, noscript, template")) continue;
            const v = clean(n.nodeValue);
            if (v) buf.push(v);
          }
          txt = buf.join(" ");
        }
        if (txt) pushChunk(txt);
      }

      // Walk open Shadow DOMs and readable same-origin iframes. When the page marks its main content,
      // only components inside it count: shadow-DOM sidebars and feedback widgets elsewhere are furniture.
      const scope = primary && primary !== root.body && primary !== root ? primary : root;
      let all = [];
      try { all = scope.querySelectorAll?.("*") || []; } catch { /* ignore */ }
      for (const el of all) {
        if (total >= maxChars) break;
        if (el.id === "__ua_ext_overlay" || el.id === "__ua_ext_highlights") continue;
        if (el.shadowRoot) {
          collectRoot(el.shadowRoot, depth + 1);
        }
        if (el.tagName === "IFRAME") {
          try {
            const doc = el.contentDocument;
            if (doc?.body) collectRoot(doc, depth + 1);
          } catch {
            /* cross-origin iframe */
          }
        }
      }
    };

    collectRoot(document, 0);
    return parts.join("\n\n").slice(0, maxChars);
  }

  function detectPdfOnPage() {
    if (String(document.contentType || "").toLowerCase() === "application/pdf") {
      return { isPdf: true, pdfUrl: location.href };
    }
    const embed = document.querySelector('embed[type="application/pdf"], object[type="application/pdf"]');
    if (embed) {
      const src = embed.getAttribute("src") || embed.getAttribute("data") || location.href;
      return { isPdf: true, pdfUrl: new URL(src, location.href).href };
    }
    if (/\.pdf(?:[?#]|$)/i.test(location.href)) {
      return { isPdf: true, pdfUrl: location.href };
    }
    return { isPdf: false, pdfUrl: "" };
  }

  function readPageContent(offset = 0, limit = 24000) {
    const selection = clean(window.getSelection?.()?.toString() || "").slice(0, 1500);
    const headings = Array.from(document.querySelectorAll("h1, h2, h3"))
      .map((h) => ({ level: h.tagName.toLowerCase(), text: clean(h.innerText).slice(0, 140) }))
      .filter((h) => h.text)
      .slice(0, 20);
    const main = primaryRegion(document) || document.body;
    const paragraphs = Array.from(main?.querySelectorAll?.("p, li") || [])
      .map((p) => clean(p.innerText))
      .filter((t) => t.length > 20)
      .slice(0, 24);
    const obs = observePage();
    const pdf = detectPdfOnPage();
    const start = Math.max(0, Number(offset) || 0);
    const size = Math.max(1000, Math.min(30000, Number(limit) || 24000));
    // Read one character past the window so we know whether more remains.
    const all = extractFullUnrestrictedText(start + size + 1) || clean(main?.innerText || obs.text);
    const alts = start === 0 ? imageAltText(1500) : "";
    const dates = start === 0 ? shadowDates() : "";
    const rows = start === 0 ? splitTableRows(6000) : "";
    const fullText = all.slice(start, start + size) + (alts ? `\n[Image text: ${alts}]` : "") + (dates ? `\n[Dates: ${dates}]` : "") + (rows ? `\n[Table rows (halves joined):\n${rows}]` : "");
    const truncated = all.length > start + size;
    return {
      url: obs.url,
      title: obs.title,
      isPdf: pdf.isPdf,
      pdfUrl: pdf.pdfUrl,
      selection,
      headings,
      paragraphs,
      elementCount: obs.elements.length,
      interactiveSummary: obs.elements
        .slice(0, 30)
        .map((e) => `${e.ref} ${e.role || e.tag} "${e.label || e.text || e.placeholder || ""}"`)
        .filter((s) => !s.endsWith('""')),
      text: fullText,
      offset: start,
      ...(truncated ? { truncated: true, nextOffset: start + size } : {}),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Non-destructive on-screen highlight layer (React/SPA-safe!)      */
  /* ---------------------------------------------------------------- */

  function clearHighlights() {
    highlightHost?.remove();
    highlightHost = null;
    return { ok: true, cleared: true };
  }

  function renderHighlightBoxes(targets) {
    clearHighlights();
    if (!targets.length) return { ok: true, count: 0, matched: [] };

    highlightHost = document.createElement("div");
    highlightHost.id = "__ua_ext_highlights";
    highlightHost.style.cssText =
      "position:absolute;top:0;left:0;width:100%;height:0;z-index:2147483645;pointer-events:none;";
    const root = highlightHost.attachShadow({ mode: "open" });

    const sx = window.scrollX;
    const sy = window.scrollY;
    const matched = [];

    const sheet = document.createElement("style");
    sheet.textContent = `
      :host { all: initial; font-family: "Geist", "Inter", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif; }
      .hl-box {
        position: absolute; pointer-events: none; border-radius: 7px;
        background: rgba(146, 119, 176, 0.16);
        border: 1.5px solid rgba(185, 163, 210, 0.85);
        box-shadow: 0 0 0 3px rgba(146, 119, 176, 0.16);
        animation: ua-hl-in 180ms cubic-bezier(0.16, 1, 0.3, 1);
      }
      .hl-badge {
        position: absolute; top: -10px; left: -2px;
        padding: 1px 5px; border-radius: 5px;
        background: #141418; color: #ededef;
        border: 1px solid rgba(185, 163, 210, 0.55);
        font-size: 11px; font-weight: 600; line-height: 1.3;
        box-shadow: 0 2px 6px rgba(0,0,0,0.4);
      }
      @keyframes ua-hl-in {
        from { opacity: 0; transform: scale(0.97); }
        to { opacity: 1; transform: scale(1); }
      }
    `;
    root.appendChild(sheet);

    let count = 0;
    for (let i = 0; i < targets.length && count < 48; i++) {
      const { el, badge } = targets[i];
      if (!el || !el.isConnected) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      count += 1;
      const label = clean(el.innerText || labelFor(el) || el.tagName).slice(0, 60);
      matched.push({ badge: badge || String(count), label });
      const box = document.createElement("div");
      box.className = "hl-box";
      box.style.left = `${Math.round(r.left + sx - 3)}px`;
      box.style.top = `${Math.round(r.top + sy - 3)}px`;
      box.style.width = `${Math.round(r.width + 6)}px`;
      box.style.height = `${Math.round(r.height + 6)}px`;
      if (badge) {
        const b = document.createElement("span");
        b.className = "hl-badge";
        b.textContent = badge;
        box.appendChild(b);
      }
      root.appendChild(box);
    }

    (document.body || document.documentElement).appendChild(highlightHost);

    // Scroll smoothly to first highlighted element if it's outside the viewport
    const firstEl = targets[0]?.el;
    if (firstEl) {
      const fr = firstEl.getBoundingClientRect();
      if (fr.top < 0 || fr.bottom > window.innerHeight) {
        firstEl.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }

    return { ok: true, count, matched: matched.slice(0, 12) };
  }

  function highlightOnScreen({ mode = "query", query = "", elementIds = [] } = {}) {
    if (!elementMap.size) observePage();

    if (elementIds?.length) {
      const list = [];
      for (const raw of elementIds) {
        const id = String(raw).replace(/^@/, "");
        const el = elementMap.get(id);
        if (el) list.push({ el, badge: `@${id}` });
      }
      return renderHighlightBoxes(list);
    }

    if (mode === "all") {
      const list = [];
      // Highlight headings + visible interactive elements in viewport
      for (const h of document.querySelectorAll("h1, h2")) {
        const r = h.getBoundingClientRect();
        if (r.width > 10 && r.height > 10 && r.bottom > 0 && r.top < window.innerHeight) {
          list.push({ el: h, badge: h.tagName.toLowerCase() });
        }
      }
      for (const [id, el] of elementMap.entries()) {
        if (list.length >= 36) break;
        const r = el.getBoundingClientRect();
        if (r.width > 8 && r.height > 8 && r.bottom > 0 && r.top < window.innerHeight) {
          list.push({ el, badge: `@${id}` });
        }
      }
      return renderHighlightBoxes(list);
    }

    const needle = clean(query).toLowerCase();
    if (!needle) return highlightOnScreen({ mode: "all" });

    const words = needle.split(/\s+/).filter((w) => w.length > 1);
    const list = [];
    const seen = new Set();

    // Search interactive elements first
    for (const [id, el] of elementMap.entries()) {
      const hay = `${labelFor(el)} ${clean(el.innerText)} ${el.getAttribute("placeholder") || ""}`.toLowerCase();
      if (hay.includes(needle) || (words.length && words.every((w) => hay.includes(w)))) {
        seen.add(el);
        list.push({ el, badge: `@${id}` });
      }
    }

    // Also search headings & visible text blocks
    for (const node of document.querySelectorAll("h1, h2, h3, h4, p, li, td, th, label, span")) {
      if (list.length >= 24) break;
      if (seen.has(node) || node.closest?.("#__ua_ext_overlay") || node.closest?.("#__ua_ext_highlights")) continue;
      if (node.children.length > 3) continue;
      const txt = clean(node.innerText);
      if (!txt || txt.length > 260) continue;
      const hay = txt.toLowerCase();
      if (hay.includes(needle) || (words.length && words.every((w) => hay.includes(w)))) {
        seen.add(node);
        list.push({ el: node, badge: "" });
      }
    }

    return renderHighlightBoxes(list);
  }

  /* ---------------------------------------------------------------- */
  /* Subtle warm outer border + GPU ghost cursor overlay              */
  /* ---------------------------------------------------------------- */

  function ensureOverlay({ profile = "unified", showVisuals = true, forceWorking = false, agent = "" } = {}) {
    blockInput = profile === "comet";
    takeoverActive = true;
    if (!showVisuals) {
      removeOverlay();
      return;
    }

    if (overlayHost) {
      applyAgentIdentity(agent);
      // Never clobber an active Paused state when background.js sends UA_OVERLAY_START mid-step or on tab return!
      if (!forceWorking && pillEl?.dataset.state === "paused") {
        return;
      }
      updateOverlayState("working", "Agate is taking over");
      return;
    }

    overlayHost = document.createElement("div");
    overlayHost.id = "__ua_ext_overlay";
    overlayHost.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;";
    const root = overlayHost.attachShadow({ mode: "open" });

    const sheet = document.createElement("style");
    sheet.textContent = `
      :host { all: initial; font-family: "Geist", "Inter", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif; }
      *, *::before, *::after { box-sizing: border-box; }
      .hairline-border {
        position: fixed; inset: 0; pointer-events: none;
        /* Soft amethyst light rising from the edges (no drawn line); strong enough to read on white pages. */
        box-shadow:
          inset 0 0 16px 2px color-mix(in srgb, var(--ua-accent, #a98bdc) 52%, transparent),
          inset 0 0 52px 10px color-mix(in srgb, var(--ua-accent, #a98bdc) 36%, transparent);
        animation: ua-fade-in 600ms ease-out both;
      }
      @keyframes ua-fade-in { from { opacity: 0; } to { opacity: 1; } }
      .target-ring {
        position: fixed; top: 0; left: 0; pointer-events: none;
        background: color-mix(in srgb, var(--ua-accent, #a98bdc) 9%, transparent);
        border-radius: 8px;
        box-shadow: 0 0 14px 3px color-mix(in srgb, var(--ua-accent, #a98bdc) 28%, transparent);
        opacity: 0;
        transition: opacity 140ms ease, transform 170ms cubic-bezier(0.16, 1, 0.3, 1), width 170ms ease, height 170ms ease;
      }
      .target-ring.visible { opacity: 1; }
      .agent-cursor {
        position: fixed; top: 0; left: 0; pointer-events: none; z-index: 3;
        transform: translate3d(-100px, -100px, 0);
        opacity: 0;
        transition: transform 180ms cubic-bezier(0.16, 1, 0.3, 1), opacity 160ms ease;
        will-change: transform, opacity;
      }
      .agent-cursor.active { opacity: 1; }
      .agent-cursor svg { display: block; overflow: visible; }
      .agent-cursor .ring {
        position: absolute; top: -9px; left: -9px; width: 24px; height: 24px;
        border-radius: 999px; border: 2px solid var(--ua-accent, #a98bdc); margin: 0 0 0 1px;
        box-shadow: 0 0 10px color-mix(in srgb, var(--ua-accent, #a98bdc) 55%, transparent);
        opacity: 0; transform: scale(0.4);
      }
      .agent-cursor.pulse .ring { animation: ua-pulse 280ms ease-out forwards; }
      @keyframes ua-pulse { 0% { opacity: 0.95; transform: scale(0.4); } 100% { opacity: 0; transform: scale(2.2); } }
      .pill {
        position: fixed; left: 50%; top: 10px; transform: translateX(-50%);
        display: inline-flex; align-items: center;
        height: 30px; padding: 0 4px 0 9px; pointer-events: auto;
        background: linear-gradient(180deg, rgba(22, 22, 24, 0.96) 0%, rgba(8, 8, 9, 0.96) 100%);
        color: #ededef;
        border: 1px solid rgba(255, 255, 255, 0.10); border-radius: 15px;
        font-size: 12px; font-weight: 500; line-height: 1; letter-spacing: -0.012em;
        box-shadow:
          0 6px 18px rgba(0, 0, 0, 0.40),
          0 1px 2px rgba(0, 0, 0, 0.35),
          inset 0 1px 0 rgba(255, 255, 255, 0.05);
        user-select: none;
        z-index: 4;
        animation: ua-pill-open 320ms cubic-bezier(0.16, 1, 0.3, 1) both;
      }
      @keyframes ua-pill-open {
        from { clip-path: inset(0 calc(50% - 15px) round 15px); opacity: 0.3; }
        to { clip-path: inset(0 0 round 15px); opacity: 1; }
      }
      .pill-left {
        display: flex; align-items: center; justify-content: center;
        flex-shrink: 0; width: 14px; height: 22px;
      }
      canvas.matrix { display: block; width: 14px; height: 14px; }
      .label {
        display: inline-flex; align-items: center; justify-content: center;
        flex: 1 1 auto; min-width: 60px; max-width: 280px; height: 22px;
        padding: 0 9px 0 5px; color: #ededef; text-align: center;
        position: relative; top: -0.5px; /* measured: balances caps and lowercase at 100% and 125% */
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        line-height: 22px;
      }
      .pill-actions {
        display: inline-flex; align-items: center; justify-content: center; gap: 4px;
        flex-shrink: 0; height: 22px; padding-left: 8px;
        border-left: 1px solid rgba(255, 255, 255, 0.12);
      }
      button.icon-btn {
        appearance: none; border: 1px solid rgba(255, 255, 255, 0.14); border-radius: 999px; cursor: pointer;
        width: 22px; height: 22px; padding: 0; margin: 0; line-height: 0; font-size: 0;
        display: grid; place-items: center;
        background: rgba(255, 255, 255, 0.07); color: #ededef;
        transition: background-color 140ms ease, transform 110ms ease, border-color 140ms ease;
      }
      button.icon-btn svg { display: block; width: 10px; height: 10px; margin: 0; pointer-events: none; }
      button.icon-btn:hover { background: rgba(255, 255, 255, 0.18); border-color: rgba(255, 255, 255, 0.24); }
      button.icon-btn:active { transform: scale(0.92); }
      button.icon-btn.stop { border-color: rgba(240, 110, 117, 0.30); background: rgba(240, 110, 117, 0.15); color: #f6a4a9; }
      button.icon-btn.stop:hover { background: rgba(240, 110, 117, 0.28); }
      [hidden] { display: none !important; }
      @media (prefers-reduced-motion: reduce) {
        .hairline-border, .pill { animation: none !important; }
      }
    `;
    root.appendChild(sheet);

    const border = document.createElement("div");
    border.className = "hairline-border";
    root.appendChild(border);

    targetRingEl = document.createElement("div");
    targetRingEl.className = "target-ring";
    root.appendChild(targetRingEl);

    cursorEl = document.createElement("div");
    cursorEl.className = "agent-cursor";
    const startX = Math.round(window.innerWidth * 0.5);
    const startY = 74;
    cursorPos = { x: startX, y: startY };
    cursorEl.style.transform = `translate3d(${startX - CURSOR_TIP.x}px,${startY - CURSOR_TIP.y}px,0)`;
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("width", "28");
    svg.setAttribute("height", "28");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("shape-rendering", "geometricPrecision");
    // Crisp dark obsidian core + razor-sharp lavender-silver outer edge (zero muddy blur filter)
    const pOuter = document.createElementNS(svgNS, "path");
    pOuter.setAttribute("d", "M3.5 2.5L19.5 10.8L12.4 13.0L9.4 20.2L3.5 2.5Z");
    pOuter.setAttribute("fill", "#0b0b0f");
    pOuter.setAttribute("stroke", "#f3eef8");
    pOuter.setAttribute("stroke-width", "1.65");
    pOuter.setAttribute("stroke-linejoin", "miter");
    pOuter.setAttribute("stroke-miterlimit", "4");
    const pAccent = document.createElementNS(svgNS, "path");
    pAccent.setAttribute("d", "M5.8 5.2L15.6 10.3L11.2 11.7L9.3 16.3L5.8 5.2Z");
    pAccent.setAttribute("fill", "none");
    pAccent.setAttribute("stroke", "var(--ua-accent, #a98bdc)");
    pAccent.setAttribute("stroke-width", "1.1");
    pAccent.setAttribute("stroke-linejoin", "miter");
    svg.append(pOuter, pAccent);
    const ring = document.createElement("span");
    ring.className = "ring";
    cursorEl.append(svg, ring);
    root.appendChild(cursorEl);

    const makeIcon = (kind) => {
      const s = document.createElementNS(svgNS, "svg");
      s.setAttribute("width", "10");
      s.setAttribute("height", "10");
      s.setAttribute("viewBox", "0 0 10 10");
      s.setAttribute("fill", "currentColor");
      s.setAttribute("aria-hidden", "true");
      if (kind === "pause") {
        const r1 = document.createElementNS(svgNS, "rect");
        r1.setAttribute("x", "2"); r1.setAttribute("y", "1.5"); r1.setAttribute("width", "2"); r1.setAttribute("height", "7"); r1.setAttribute("rx", "0.7");
        const r2 = document.createElementNS(svgNS, "rect");
        r2.setAttribute("x", "6"); r2.setAttribute("y", "1.5"); r2.setAttribute("width", "2"); r2.setAttribute("height", "7"); r2.setAttribute("rx", "0.7");
        s.append(r1, r2);
      } else if (kind === "play") {
        const pl = document.createElementNS(svgNS, "path");
        pl.setAttribute("d", "M2.6 1.6C2.6 1.2 3.05 0.95 3.4 1.18L8.4 4.58C8.72 4.8 8.72 5.2 8.4 5.42L3.4 8.82C3.05 9.05 2.6 8.8 2.6 8.4V1.6Z");
        s.appendChild(pl);
      } else {
        const sq = document.createElementNS(svgNS, "rect");
        sq.setAttribute("x", "2"); sq.setAttribute("y", "2"); sq.setAttribute("width", "6"); sq.setAttribute("height", "6"); sq.setAttribute("rx", "1.4");
        s.appendChild(sq);
      }
      return s;
    };

    pillEl = document.createElement("div");
    pillEl.className = "pill";
    pillEl.dataset.state = "working";
    const leftSlot = document.createElement("div");
    leftSlot.className = "pill-left";
    matrixCanvas = document.createElement("canvas");
    matrixCanvas.className = "matrix";
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    matrixCanvas._dpr = dpr;
    matrixCanvas.width = Math.round(MX.W * dpr);
    matrixCanvas.height = Math.round(MX.H * dpr);
    leftSlot.appendChild(matrixCanvas);

    pillLabel = document.createElement("span");
    pillLabel.className = "label";
    pillLabel.textContent = "Agate is taking over";

    const actionsSlot = document.createElement("div");
    actionsSlot.className = "pill-actions";
    // The pill is an emergency brake: Stop only. Pause/resume (with guidance) lives in the side panel.
    const stopBtn = document.createElement("button");
    stopBtn.className = "icon-btn stop";
    stopBtn.type = "button";
    stopBtn.title = "Stop (Esc)";
    stopBtn.setAttribute("aria-label", "Stop");
    stopBtn.appendChild(makeIcon("stop"));
    actionsSlot.append(stopBtn);

    pillEl.append(leftSlot, pillLabel, actionsSlot);
    pillEl._makeIcon = makeIcon;
    root.appendChild(pillEl);

    // Isolate the pill from host page pointer/mouse capture traps (React modals, Docs, quizzes)
    for (const evt of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      pillEl.addEventListener(evt, (e) => {
        e.stopPropagation();
      });
    }

    const triggerStop = (e) => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      // Immediately dismiss the pill & border locally so an orphaned overlay can NEVER get stuck!
      removeOverlay();
      try {
        chrome.runtime.sendMessage({ type: "OVERLAY_STOP" }, () => {
          void chrome.runtime.lastError;
        });
      } catch {
        /* ignore */
      }
    };

    stopBtn.addEventListener("click", triggerStop);
    (document.documentElement || document.body).appendChild(overlayHost);
    // Keep agent cursor visibly active from overlay mount until pause/done/stop (no 650ms flicker!)
    if (cursorEl) cursorEl.classList.add("active");
    applyAgentIdentity(agent);
    mxSwell = 0;
    mxLast = 0;
    syncOverlayVisibility();
    try {
      chrome.runtime.sendMessage({ type: "PANEL_FOCUS_QUERY" }, (resp) => {
        if (chrome.runtime.lastError) return;
        panelFocused = Boolean(resp?.focused);
        syncOverlayVisibility();
      });
    } catch {
      /* extension reloaded */
    }
    drawMatrix(performance.now());
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function showTargetRing(rect) {
    if (!targetRingEl || !rect || rect.width <= 0 || rect.height <= 0) return;
    const pad = 3;
    targetRingEl.style.transform = `translate3d(${Math.round(rect.left - pad)}px,${Math.round(rect.top - pad)}px,0)`;
    targetRingEl.style.width = `${Math.round(rect.width + pad * 2)}px`;
    targetRingEl.style.height = `${Math.round(rect.height + pad * 2)}px`;
    targetRingEl.classList.add("visible");
  }

  function hideTargetRing() {
    targetRingEl?.classList.remove("visible");
  }

  let cursorFadeTimer = null;

  function moveCursor(x, y, pulse = true) {
    if (!cursorEl) return;
    clearTimeout(cursorFadeTimer);
    cursorEl.hidden = false;
    cursorEl.classList.add("active");
    cursorPos = { x: Math.round(x), y: Math.round(y) };
    // Offset by the arrow's tip so the tip (not the glyph's corner) sits exactly on the target.
    cursorEl.style.transform = `translate3d(${cursorPos.x - CURSOR_TIP.x}px,${cursorPos.y - CURSOR_TIP.y}px,0)`;
    if (pulse) {
      cursorEl.classList.remove("pulse");
      void cursorEl.offsetWidth;
      cursorEl.classList.add("pulse");
    }
  }

  /**
   * Visibly glide the agent cursor to an element, highlight its bounding box,
   * and play the click ripple BEFORE triggering navigation/click so the user
   * always sees exactly what the agent is about to interact with.
   */
  async function glideCursorToElement(el, actionLabel, { fast = false } = {}) {
    if (!overlayHost) return;
    if (actionLabel && pillLabel) pillLabel.textContent = actionLabel;
    // In background tabs Chrome/Edge aggressively throttle setTimeout (1s-60s+):
    // skip animation sleeps so background tasks run at full speed with zero stalling!
    if (document.hidden || !overlayInFront()) return;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    showTargetRing(r);
    // Force initial layout commit if cursor was previously hidden
    if (cursorEl && cursorEl.hidden) {
      cursorEl.hidden = false;
      void cursorEl.offsetWidth;
    }
    if (fast) {
      // MCP / relay reflex mode: show instant cursor & click ripple with zero artificial animation sleep!
      moveCursor(cx, cy, true);
      setTimeout(hideTargetRing, 140);
      return;
    }
    const dist = Math.hypot(cx - cursorPos.x, cy - cursorPos.y);
    moveCursor(cx, cy, false);
    if (dist > 6) {
      await sleep(140);
    }
    moveCursor(cx, cy, true);
    await sleep(60);
    setTimeout(hideTargetRing, 180);
  }

  function updateOverlayState(state, message) {
    if (!pillEl) return;
    pillEl.dataset.state = state;
    startMatrix();
    if (message) pillLabel.textContent = message;
    if (state === "paused") {
      if (cursorEl) cursorEl.hidden = true;
      hideTargetRing();
    } else if (state === "stopped") {
      removeOverlay();
    } else if (state === "done") {
      takeoverActive = false;
      if (cursorEl) cursorEl.hidden = true;
      hideTargetRing();
      // In background tabs Chrome throttles setTimeout: remove immediately so no stale overlay lingers!
      if (document.hidden) removeOverlay();
      else setTimeout(removeOverlay, 550);
    } else {
      if (cursorEl) cursorEl.hidden = false;
    }
  }

  function removeOverlay() {
    takeoverActive = false;
    if (matrixRaf) cancelAnimationFrame(matrixRaf);
    matrixRaf = 0;
    matrixCanvas = null;
    overlayHost?.remove();
    overlayHost = null;
    cursorEl = null;
    targetRingEl = null;
    pillEl = null;
  }

  function resolveEl(rawId, semanticTarget = "", prefer = "") {
    const raw = String(rawId || "").trim();
    const id = raw.replace(/^@/, "");
    let rebindNeedle = "";
    if (id && /^e\d+$/i.test(id)) {
      // Stale-document ref safety (vercel-labs/agent-browser pattern): if URL changed since last snapshot,
      // invalidate old @eN refs instead of acting on an unrelated node on the new page!
      if (observedUrl && observedUrl !== location.href) {
        elementMap.clear();
        elementMetaMap.clear();
      } else {
        const el = elementMap.get(id);
        if (el && el.isConnected) return el;
        // SPA auto-rebind: if React/Vue re-rendered and detached the old DOM node,
        // automatically re-find the matching element by its remembered label/text/placeholder!
        const meta = elementMetaMap.get(id);
        if (meta) rebindNeedle = meta.label || meta.text || meta.placeholder || meta.name || "";
      }
    }
    // Refless semantic targeting: match by visible label/text/placeholder/name
    // without requiring a separate snapshot round-trip first!
    const needle = clean(semanticTarget || rebindNeedle || (!/^e\d+$/i.test(id) ? raw : "")).toLowerCase();
    if (!needle) return null;
    // A named target may be scrolled out of view ("Go to second page" below a long form): the
    // snapshot hides off-screen clutter, but resolving a name must see the whole page.
    const obs = observePage({ includeOffscreen: true });
    let bestEl = null;
    let bestScore = 0;
    for (const item of obs.elements) {
      const el = elementMap.get(item.id);
      if (!el || !el.isConnected) continue;
      const fields = [item.label, item.text, item.placeholder, item.name, item.href]
        .map((v) => clean(v).toLowerCase())
        .filter(Boolean);
      let score = 0;
      for (const f of fields) {
        if (f === needle) score = Math.max(score, 100);
        else if (f.startsWith(needle)) score = Math.max(score, 85);
        else if (f.includes(needle)) score = Math.max(score, 65);
      }
      // Same name on a field and a button ("Search" box + "Search" button): clicking means the button,
      // typing or selecting means the field.
      if (score && prefer) {
        const tag = el.tagName.toLowerCase();
        const typ = clean(el.getAttribute("type")).toLowerCase();
        const isEntry = el.isContentEditable || tag === "textarea" || tag === "select" || (tag === "input" && !["submit", "button", "reset", "checkbox", "radio", "image"].includes(typ));
        if (prefer === "field" ? isEntry : !isEntry) score += 5;
      }
      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }
    return bestEl;
  }

  async function executeFastDomAction(action) {
    const { tool, args = {} } = action;

    if (tool === "page.dismissCookies") {
      // Cleanly dismiss intrusive cookie consent modals
      const rejectSelectors = [
        "#onetrust-reject-all-handler",
        "#CybotCookiebotDialogBodyButtonDecline",
        'button[data-testid="cookie-policy-manage-dialog-decline-button"]',
        'button[id*="reject" i]',
        'button[class*="reject" i]',
      ];
      let targetBtn = null;
      for (const sel of rejectSelectors) {
        const cand = document.querySelector(sel);
        if (cand && cand.offsetParent !== null) {
          targetBtn = cand;
          break;
        }
      }
      if (!targetBtn) {
        const btns = Array.from(document.querySelectorAll('button, a[role="button"], [role="button"]'));
        targetBtn =
          btns.find((b) => {
            if (!b.offsetParent) return false;
            const txt = clean(b.innerText || b.getAttribute("aria-label") || "");
            return /^(reject all|decline all|deny all|only essential|essential only|necessary only|refuse all|continue without accepting)$/i.test(txt);
          }) || null;
      }
      if (!targetBtn) return { ok: true, verdict: "confirmed", dismissed: false };
      targetBtn.click();
      return { ok: true, verdict: "confirmed", dismissed: true, label: clean(targetBtn.innerText || targetBtn.id).slice(0, 60) };
    }

    if (tool === "page.find") {
      // Search the whole page (off-screen and not-yet-scrolled-to parts too) and bring the first match
      // into view, so the next observation's text starts there.
      const query = String(args.text ?? args.query ?? "").trim();
      if (!query) return { ok: false, code: "BAD_ARGS", error: "page.find needs text" };
      if (pillLabel) pillLabel.textContent = `Finding "${query.slice(0, 30)}"`;
      let found = findOnPage(query, Number(args.max) || 5);
      if (!found.matches.length && !document.hidden) {
        // (A hidden tab neither renders nor loads on scroll, and its timers are throttled: no sweep.)
        // Reviews, comments and "more" sections often load only when scrolled near (Allrecipes'
        // reviews). Sweep down the page once so they load, then search again; restore the view if
        // it is still not there.
        const panel = scrollTarget(null);
        const pos = () => (panel ? panel.scrollTop : window.scrollY);
        const startY = pos();
        const stepPx = Math.max(400, Math.round((panel ? panel.clientHeight : window.innerHeight || 700) * 1.5));
        for (let i = 0; i < 14 && !found.matches.length; i++) {
          const before = pos();
          if (panel) panel.scrollTo({ top: before + stepPx, behavior: "instant" });
          else window.scrollTo({ top: before + stepPx, behavior: "instant" });
          await sleep(260);
          found = findOnPage(query, Number(args.max) || 5);
          if (pos() <= before + 2) break; // the bottom
        }
        if (!found.matches.length) {
          if (panel) panel.scrollTo({ top: startY, behavior: "instant" });
          else window.scrollTo({ top: startY, behavior: "instant" });
        }
      }
      if (!found.matches.length) {
        return { ok: true, verdict: `not found: "${query}" is not on this page (${found.scanned} characters searched). Try another word, or the page may load it on scroll or behind a tab/button.`, matches: [] };
      }
      return {
        ok: true,
        verdict: `found ${found.total} match${found.total === 1 ? "" : "es"} for "${query}"; ${found.scrolled ? "scrolled to the first shown" : "none shown (all in closed menus/dialogs): open the control that shows it (e.g. its Sort/More button), then look again"}. ${found.matches.map((m, i) => `[${i + 1}] …${m}…`).join(" ")}`.slice(0, 2400),
        matches: found.matches,
      };
    }

    if (tool === "page.scroll") {
      if (pillLabel) pillLabel.textContent = "Scrolling page";
      if (overlayHost && !document.hidden) {
        moveCursor(window.innerWidth * 0.5, window.innerHeight * 0.5, true);
        await sleep(80);
      }
      // Smooth only for a person watching: in Agate's background window animation frames are throttled
      // and a smooth scroll crawls (Allrecipes moved 102 px of 2000 before the next look).
      const from = args.elementId ? resolveEl(args.elementId, "") : null;
      const watched = !document.hidden && document.hasFocus();
      const s = scrollPageBy(Number(args.dy || 600), Number(args.dx || 0), from, watched);
      if (watched) await sleep(220);
      else if (!document.hidden) await sleep(120);
      const now = Math.round(s.now());
      const moved = Math.abs(now - s.before) > 2;
      const where = s.el ? "the page's scrolling panel" : "the page";
      return {
        ok: true,
        verdict: moved ? `confirmed: scrolled ${where} to ${now}px` : `no movement: ${where} is already at its ${Number(args.dy || 600) > 0 ? "bottom" : "top"}`,
        x: Math.round(window.scrollX),
        y: s.el ? now : Math.round(window.scrollY),
      };
    }

    if (tool === "page.press") {
      const target = document.activeElement || document.body;
      const key = String(args.key || "Enter");
      // Same rule as page.type: no characters into password fields, not even one key at a time.
      if (key.length === 1 && isPrivateInput(target)) {
        return { ok: false, code: "PRIVATE_FIELD", error: "Refused typing into a password field — user input required." };
      }
      if (pillLabel) pillLabel.textContent = `Pressing ${key}`;
      const codes = { Enter: 13, Escape: 27, Tab: 9, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Backspace: 8, " ": 32 };
      const init = { key, code: key === " " ? "Space" : key, keyCode: codes[key] || 0, which: codes[key] || 0, bubbles: true, cancelable: true };
      const proceed = target.dispatchEvent(new KeyboardEvent("keydown", init));
      if (key === "Enter") target.dispatchEvent(new KeyboardEvent("keypress", init));
      target.dispatchEvent(new KeyboardEvent("keyup", init));
      // Synthetic Enter never triggers the browser's implicit form submission; do what a real Enter does.
      let submitted = false;
      if (proceed && key === "Enter" && target instanceof HTMLInputElement && target.form &&
          !/^(button|submit|reset|checkbox|radio|file|image|hidden)$/i.test(target.type || "")) {
        try {
          target.form.requestSubmit();
          submitted = true;
        } catch {
          /* invalid form: the page shows its own validation */
        }
      }
      return { ok: true, verdict: "confirmed", key, ...(submitted ? { submitted: true } : {}) };
    }

    if (tool === "page.dragAt") {
      const x1 = Math.round(Number(args.x1 ?? args.x));
      const y1 = Math.round(Number(args.y1 ?? args.y));
      const x2 = Math.round(Number(args.x2 ?? args.toX));
      const y2 = Math.round(Number(args.y2 ?? args.toY));
      if (![x1, y1, x2, y2].every(Number.isFinite)) {
        return { ok: false, verdict: "error", error: "page.dragAt requires numeric x1, y1, x2, y2 viewport coordinates" };
      }
      const steps = Math.max(2, Math.min(30, Math.round(Number(args.steps) || 10)));
      if (pillLabel) pillLabel.textContent = `Dragging (${x1},${y1}) → (${x2},${y2})`;
      if (overlayHost && !document.hidden) moveCursor(x1, y1, false);
      const startEl = elementFromPointDeep(x1, y1) || document.body;
      if (typeof startEl.focus === "function") startEl.focus({ preventScroll: true });
      const baseOpts = { bubbles: true, cancelable: true, view: window, button: 0, buttons: 1, pointerId: 1, isPrimary: true };
      startEl.dispatchEvent(new PointerEvent("pointerdown", { ...baseOpts, clientX: x1, clientY: y1 }));
      startEl.dispatchEvent(new MouseEvent("mousedown", { ...baseOpts, clientX: x1, clientY: y1 }));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const cx = Math.round(x1 + (x2 - x1) * t);
        const cy = Math.round(y1 + (y2 - y1) * t);
        if (overlayHost && !document.hidden) moveCursor(cx, cy, false);
        const curEl = elementFromPointDeep(cx, cy) || startEl;
        curEl.dispatchEvent(new PointerEvent("pointermove", { ...baseOpts, clientX: cx, clientY: cy }));
        curEl.dispatchEvent(new MouseEvent("mousemove", { ...baseOpts, clientX: cx, clientY: cy }));
        if (!document.hidden && i < steps) await sleep(12);
      }
      const endEl = elementFromPointDeep(x2, y2) || startEl;
      const upOpts = { ...baseOpts, buttons: 0, clientX: x2, clientY: y2 };
      endEl.dispatchEvent(new PointerEvent("pointerup", upOpts));
      endEl.dispatchEvent(new MouseEvent("mouseup", upOpts));
      return { ok: true, verdict: "confirmed", from: { x: x1, y: y1 }, to: { x: x2, y: y2 }, steps, tag: startEl.tagName?.toLowerCase() };
    }

    if (tool === "page.hoverAt") {
      const x = Math.round(Number(args.x));
      const y = Math.round(Number(args.y));
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return { ok: false, verdict: "error", error: "page.hoverAt requires numeric x and y viewport coordinates" };
      }
      if (pillLabel) pillLabel.textContent = `Hovering (${x}, ${y})`;
      if (overlayHost && !document.hidden) moveCursor(x, y, false);
      const hit = elementFromPointDeep(x, y) || document.body;
      const opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
      hit.dispatchEvent(new PointerEvent("pointerover", opts));
      hit.dispatchEvent(new MouseEvent("mouseover", opts));
      hit.dispatchEvent(new PointerEvent("pointermove", opts));
      hit.dispatchEvent(new MouseEvent("mousemove", opts));
      return { ok: true, verdict: "confirmed", x, y, tag: hit.tagName?.toLowerCase(), text: clean(hit.innerText || hit.textContent || "").slice(0, 80) };
    }

    if (tool === "page.clickAt" || tool === "page.typeAt") {
      const x = Math.round(Number(args.x));
      const y = Math.round(Number(args.y));
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return { ok: false, verdict: "error", error: `${tool} requires numeric x and y viewport coordinates` };
      }
      const btn = String(args.button || "left").toLowerCase();
      const buttonCode = btn === "right" ? 2 : btn === "middle" ? 1 : 0;
      const clickCount = Math.max(1, Math.min(3, Math.round(Number(args.clickCount) || 1)));
      if (pillLabel) pillLabel.textContent = tool === "page.clickAt" ? `Clicking (${x}, ${y})` : `Typing at (${x}, ${y})`;
      if (overlayHost && !document.hidden) {
        moveCursor(x, y, true);
        await sleep(120);
      }
      const hit = elementFromPointDeep(x, y) || document.body;
      if (typeof hit.focus === "function") hit.focus({ preventScroll: true });
      const opts = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: x,
        clientY: y,
        button: buttonCode,
        buttons: buttonCode === 2 ? 2 : buttonCode === 1 ? 4 : 1,
        detail: clickCount,
      };
      for (let c = 1; c <= clickCount; c++) {
        const cOpts = { ...opts, detail: c };
        hit.dispatchEvent(new PointerEvent("pointerdown", cOpts));
        hit.dispatchEvent(new MouseEvent("mousedown", cOpts));
        hit.dispatchEvent(new PointerEvent("pointerup", { ...cOpts, buttons: 0 }));
        hit.dispatchEvent(new MouseEvent("mouseup", { ...cOpts, buttons: 0 }));
        if (buttonCode === 2) {
          hit.dispatchEvent(new MouseEvent("contextmenu", cOpts));
        } else if (c === 1 && typeof hit.click === "function") {
          hit.click();
        } else {
          hit.dispatchEvent(new MouseEvent("click", cOpts));
        }
      }
      if (clickCount === 2 && buttonCode === 0) {
        hit.dispatchEvent(new MouseEvent("dblclick", opts));
      }

      if (tool === "page.typeAt") {
        const text = String(args.text ?? "");
        if (hit.isContentEditable) {
          document.execCommand("insertText", false, text);
        } else if ("value" in hit) {
          const proto = hit.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, "value");
          if (desc?.set) desc.set.call(hit, text);
          else hit.value = text;
          hit.dispatchEvent(new Event("input", { bubbles: true }));
          hit.dispatchEvent(new Event("change", { bubbles: true }));
        }
        if (args.submit) {
          hit.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          hit.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        }
        return { ok: true, verdict: "confirmed", x, y, typed: text.length, tag: hit.tagName?.toLowerCase() };
      }
      return { ok: true, verdict: "confirmed", x, y, tag: hit.tagName?.toLowerCase(), text: clean(hit.innerText || hit.textContent || "").slice(0, 80) };
    }

    if (tool === "page.upload") {
      const fileName = String(args.fileName || args.name || "attachment.txt").trim() || "attachment.txt";
      const mimeType = String(args.mimeType || args.type || "application/octet-stream");
      let el = resolveEl(args.elementId, args.target || args.label || "");
      let inputEl = null;
      if (el && el.tagName === "INPUT" && el.type === "file") {
        inputEl = el;
      } else if (el?.control && el.control.tagName === "INPUT" && el.control.type === "file") {
        inputEl = el.control;
      } else if (el?.querySelector) {
        inputEl = el.querySelector('input[type="file"]:not([disabled])') || el.closest?.("form")?.querySelector('input[type="file"]:not([disabled])');
      }
      if (!inputEl) {
        inputEl = document.querySelector('input[type="file"]:not([disabled])');
      }
      if (!inputEl) {
        return { ok: false, code: "ELEMENT_NOT_FOUND", error: "No <input type=\"file\"> found on the page for upload." };
      }
      let bytes;
      if (typeof args.base64 === "string" && args.base64.length > 0) {
        const raw = args.base64.replace(/^data:[^;]+;base64,/i, "");
        const bin = atob(raw);
        bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } else if (typeof args.text === "string") {
        bytes = new TextEncoder().encode(args.text);
      } else {
        return { ok: false, verdict: "error", error: `No file content provided for "${fileName}".` };
      }
      if (pillLabel) pillLabel.textContent = `Attaching ${fileName.slice(0, 22)}`;
      const dt = new DataTransfer();
      if (args.append && inputEl.files?.length) {
        for (const existing of inputEl.files) dt.items.add(existing);
      }
      dt.items.add(new File([bytes], fileName, { type: mimeType }));
      inputEl.files = dt.files;
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      inputEl.dispatchEvent(new Event("change", { bubbles: true }));
      return {
        ok: true,
        verdict: inputEl.files?.length > 0 ? "confirmed" : "suspected_noop",
        uploaded: fileName,
        mimeType,
        bytes: bytes.length,
        filesCount: inputEl.files?.length || 0,
      };
    }

    const el = resolveEl(args.elementId, args.target || args.label || "", tool === "page.click" ? "action" : "field");
    if (!el) {
      // OpenBase-style closest-element recovery: return the top matching visible refs so the
      // model recovers in one step instead of guessing blindly.
      const wantRaw = String(args.target || args.label || args.elementId || "").trim();
      const wantTokens = wantRaw.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
      const candidates = [];
      for (const [refId, node] of elementMap.entries()) {
        if (!node || !node.isConnected) continue;
        const lbl = clean(labelFor(node) || node.innerText || node.getAttribute?.("placeholder") || "").slice(0, 60);
        if (!lbl) continue;
        const low = lbl.toLowerCase();
        let score = 0;
        if (wantRaw && low.includes(wantRaw.toLowerCase())) score += 8;
        for (const tok of wantTokens) if (low.includes(tok)) score += 3;
        const role = node.getAttribute?.("role") || node.tagName?.toLowerCase() || "element";
        candidates.push({ ref: `@${refId}`, role, label: lbl, score });
      }
      candidates.sort((a, b) => b.score - a.score);
      const closest = candidates.slice(0, 5);
      const hint = closest.length
        ? ` Closest visible controls: ${closest.map((c) => `${c.ref} ${c.role} "${c.label}"`).join(", ")}`
        : "";
      return {
        ok: false,
        code: "STALE_REF",
        error: `STALE_REF: Element ${args.elementId || args.target} not found.${hint}`,
        closest,
      };
    }

    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const targetName = (labelFor(el) || clean(el.innerText) || args.elementId || args.target || "").slice(0, 28);
    const verb = tool === "page.click" ? "Clicking" : tool === "page.type" ? "Typing in" : "Selecting";
    await glideCursorToElement(el, targetName ? `${verb} ${targetName}` : `${verb} element`, { fast: Boolean(args.fast) });
    const r = el.getBoundingClientRect();
    let cx = r.left + r.width / 2;
    let cy = r.top + r.height / 2;

    if (tool === "page.click") {
      if (await stillDisabled(el)) return { ok: false, code: "DISABLED", error: DISABLED_ERROR };
      // (Inside a frame the point belongs to the frame's own document: coverAt says "" there.)
      const { cover, x: ax, y: ay } = await aimAt(el);
      const intercepted = Boolean(cover);
      cx = ax;
      cy = ay;
      startChangeWatch(el);
      const beforeChecked = typeof el.checked === "boolean" ? el.checked : null;
      if (typeof el.focus === "function") el.focus({ preventScroll: true });
      const btnName = String(args.button || "left").toLowerCase();
      const buttonCode = btnName === "right" ? 2 : btnName === "middle" ? 1 : 0;
      const clickCount = Math.max(1, Math.min(3, Number(args.clickCount) || 1));
      const mods = Array.isArray(args.modifiers) ? args.modifiers.map((m) => String(m).toLowerCase()) : [];
      const opts = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: cx,
        clientY: cy,
        button: buttonCode,
        buttons: buttonCode === 2 ? 2 : buttonCode === 1 ? 4 : 1,
        detail: clickCount,
        ctrlKey: mods.includes("control") || mods.includes("ctrl"),
        shiftKey: mods.includes("shift"),
        altKey: mods.includes("alt"),
        metaKey: mods.includes("meta") || mods.includes("cmd") || mods.includes("command"),
      };
      const clickTarget =
        (el.getAttribute("role") === "option" || el.tagName === "LI") && el.querySelector("a[href]")
          ? el.querySelector("a[href]")
          : el;
      for (let c = 1; c <= clickCount; c++) {
        const stepOpts = { ...opts, detail: c };
        clickTarget.dispatchEvent(new PointerEvent("pointerdown", stepOpts));
        clickTarget.dispatchEvent(new MouseEvent("mousedown", stepOpts));
        clickTarget.dispatchEvent(new PointerEvent("pointerup", { ...stepOpts, buttons: 0 }));
        clickTarget.dispatchEvent(new MouseEvent("mouseup", { ...stepOpts, buttons: 0 }));
        if (buttonCode === 0 && !opts.ctrlKey && !opts.shiftKey && !opts.altKey && !opts.metaKey && c === 1) {
          clickTarget.click();
        } else if (buttonCode === 2) {
          clickTarget.dispatchEvent(new MouseEvent("contextmenu", stepOpts));
        } else {
          clickTarget.dispatchEvent(new MouseEvent("click", stepOpts));
        }
      }
      if (clickCount >= 2 && buttonCode === 0) {
        el.dispatchEvent(new MouseEvent("dblclick", opts));
      }
      const afterChecked = typeof el.checked === "boolean" ? el.checked : null;
      const verdict = intercepted
        ? `suspected_noop: covered by ${cover}; the click was sent to the element anyway, so check whether it worked before clicking again`
        : beforeChecked !== null && beforeChecked === afterChecked && el.type === "checkbox"
          ? "suspected_noop"
          : "confirmed";
      return { ok: true, verdict, clicked: args.elementId || args.target, button: btnName, clickCount, x: Math.round(cx), y: Math.round(cy) };
    }

    if (tool === "page.type") {
      if (isPrivateInput(el)) {
        return { ok: false, code: "PRIVATE_FIELD", error: "Refused typing into sensitive password/payment field — user input required." };
      }
      if (typeof el.focus === "function") el.focus({ preventScroll: true });
      const text = String(args.text ?? "");
      if (el.isContentEditable) {
        // ProseMirror / ChatGPT / Lexical safe clear & insert (never wipe inner <p> nodes via textContent="")
        try {
          const sel = window.getSelection?.();
          if (args.clear !== false && sel) {
            const range = document.createRange();
            range.selectNodeContents(el);
            sel.removeAllRanges();
            sel.addRange(range);
            document.execCommand("delete", false);
          }
          const inserted = document.execCommand("insertText", false, text);
          if (!inserted || !(el.innerText || "").includes(text.slice(0, 24))) {
            el.textContent = args.clear !== false ? text : `${el.textContent || ""}${text}`;
            el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
          }
        } catch {
          el.textContent = text;
          el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        }
      } else {
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        const nextVal = args.clear !== false ? text : `${el.value ?? ""}${text}`;
        el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
        if (setter) setter.call(el, nextVal);
        else el.value = nextVal;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const actual = "value" in el ? String(el.value ?? "") : String(el.innerText ?? el.textContent ?? "");
      const probe = text.slice(0, 48).trim();
      const verdict = !probe || actual.includes(probe) ? "confirmed" : "suspected_noop";
      if (args.submit) {
        // Never stall on Chrome's background-tab setTimeout throttling when document.hidden is true!
        if (!document.hidden) await sleep(160);
        // Lazy-hydrated search widgets (e.g. Wikipedia Vector 2022 Vue Codex TypeaheadSearch) replace or reset
        // the static <input name="search"> right after focus. Re-locate the live input and ensure its value is intact
        // BEFORE submitting so clicking Search never submits an empty form (`Special:Search?search=`)!
        let submitEl = el;
        const fieldName = el.getAttribute?.("name") || "";
        if (!submitEl.isConnected) {
          const ae = document.activeElement;
          if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable)) {
            submitEl = ae;
          } else if (fieldName) {
            submitEl = document.querySelector(`input[name="${CSS.escape(fieldName)}"]`) || submitEl;
          } else {
            submitEl = document.querySelector('input[type="search"], input[role="combobox"]') || submitEl;
          }
        }
        if (submitEl && !submitEl.isContentEditable && "value" in submitEl && text && !String(submitEl.value || "").trim()) {
          const p2 = submitEl.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const s2 = Object.getOwnPropertyDescriptor(p2, "value")?.set;
          if (s2) s2.call(submitEl, text);
          else submitEl.value = text;
          submitEl.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
          submitEl.dispatchEvent(new Event("change", { bubbles: true }));
          if (!document.hidden) await sleep(60);
        }
        const form = submitEl?.form || submitEl?.closest?.("form");
        const formBtn = form
          ? form.querySelector('button[type="submit"]:not([disabled]), input[type="submit"]:not([disabled]), button[aria-label*="Search" i]:not([disabled])') ||
            Array.from(form.querySelectorAll("button:not([disabled])")).find((b) =>
              /^(search|go|submit|send)$/i.test(clean(b.innerText || b.textContent || "")),
            )
          : null;
        // Prefer dedicated Send button on AI chat UIs (ChatGPT/Claude/Gemini) or form Search/Submit button
        const sendBtn =
          document.querySelector('button[data-testid="send-button"]:not([disabled])') ||
          document.querySelector('button[aria-label*="Send prompt" i]:not([disabled])') ||
          document.querySelector('button[aria-label="Send message" i]:not([disabled])') ||
          formBtn;
        if (sendBtn) {
          sendBtn.click();
        } else {
          const keyInit = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
          submitEl.dispatchEvent(new KeyboardEvent("keydown", keyInit));
          submitEl.dispatchEvent(new KeyboardEvent("keypress", keyInit));
          submitEl.dispatchEvent(new KeyboardEvent("keyup", keyInit));
          if (form && typeof form.requestSubmit === "function") {
            try { form.requestSubmit(); } catch { /* ignore */ }
          }
        }
      }
      return { ok: true, verdict, elementId: args.elementId, typed: text.length, submitted: Boolean(args.submit) };
    }

    if (tool === "page.select" && !(el instanceof HTMLSelectElement)) {
      return await selectCustomOption(el, String(args.value ?? args.option ?? args.text ?? ""));
    }

    if (tool === "page.select") {
      const wanted = String(args.value ?? "");
      const options = Array.from(el.options || []);
      const match =
        options.find((o) => o.value === wanted) ||
        options.find((o) => o.text.trim() === wanted) ||
        options.find((o) => o.text.toLowerCase().includes(wanted.toLowerCase()));
      if (!match) return { ok: false, error: `Option "${wanted}" not found` };
      el.value = match.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, verdict: el.value === match.value ? "confirmed" : "suspected_noop", value: match.value };
    }

    return { ok: false, error: `Unsupported action ${tool}` };
  }

  // Custom drop-downs (div/ARIA comboboxes: React Select, MUI, Headless UI...): open it, find the
  // option by its text (also in pop-ups rendered elsewhere in the page), click it, check it took.
  function fireClick(node) {
    const r = node.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 1 };
    try { node.dispatchEvent(new PointerEvent("pointerdown", { ...o, pointerId: 1, pointerType: "mouse", isPrimary: true })); } catch { /* old pages */ }
    node.dispatchEvent(new MouseEvent("mousedown", o));
    if (typeof node.focus === "function") node.focus({ preventScroll: true });
    try { node.dispatchEvent(new PointerEvent("pointerup", { ...o, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true })); } catch { /* old pages */ }
    node.dispatchEvent(new MouseEvent("mouseup", { ...o, buttons: 0 }));
    node.dispatchEvent(new MouseEvent("click", { ...o, buttons: 0 }));
  }
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
  function optionCandidates(box, { page = true } = {}) {
    const scopes = [];
    for (const attr of ["aria-controls", "aria-owns"]) {
      for (const id of String(box.getAttribute(attr) || "").split(/\s+/).filter(Boolean)) {
        const t = document.getElementById(id);
        if (t) scopes.push(t);
      }
    }
    scopes.push(box);
    if (page) scopes.push(document);
    const seen = new Set();
    const out = [];
    for (const sc of scopes) {
      for (const n of sc.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemradio"], [role="treeitem"], li, [data-value]')) {
        if (seen.has(n) || n.closest("#__ua_ext_overlay")) continue;
        seen.add(n);
        const r = n.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) out.push(n);
      }
      if (out.length) break; // the nearest scope with visible options wins
    }
    return out;
  }
  async function selectCustomOption(box, wanted) {
    const want = norm(wanted);
    if (!want) return { ok: false, code: "BAD_ARGS", error: "page.select needs the option text as value" };
    const pick = (list) =>
      list.find((n) => norm(n.getAttribute("data-value")) === want || norm(n.innerText || n.textContent) === want) ||
      list.find((n) => norm(n.innerText || n.textContent).startsWith(want)) ||
      list.find((n) => norm(n.innerText || n.textContent).includes(want));
    // A type-to-filter combobox (an input) narrows its list from the typed text.
    const input = box instanceof HTMLInputElement ? box : box.querySelector?.("input:not([type=hidden])");
    // Closed: only the drop-down's own (or aria-controls) options count, never a look-alike elsewhere.
    let match = pick(optionCandidates(box, { page: false }).filter((n) => n !== box && !n.contains(box)));
    if (!match) {
      // Opened: page-wide (pop-ups render in portals), but only real options or items that appeared
      // with the opening, so a nav link with the same text is never picked.
      const before = new Set(optionCandidates(box));
      const isOption = (n) => /^(option|menuitem|menuitemradio|treeitem)$/.test(n.getAttribute("role") || "");
      const fresh = (n) => n !== box && !n.contains(box) && (isOption(n) || !before.has(n));
      fireClick(box);
      if (input) {
        input.focus({ preventScroll: true });
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter ? setter.call(input, wanted) : (input.value = wanted);
        input.dispatchEvent(new InputEvent("input", { bubbles: true, data: wanted, inputType: "insertText" }));
      }
      for (let i = 0; i < 12 && !match; i++) {
        await sleep(100);
        match = pick(optionCandidates(box).filter(fresh));
      }
    }
    if (!match) {
      const seen = optionCandidates(box).slice(0, 12).map((n) => clean(n.innerText || n.textContent)).filter(Boolean);
      return { ok: false, code: "NOT_FOUND", error: `Option "${wanted}" not found in this drop-down${seen.length ? `. Options: ${seen.join(" | ")}` : ""}` };
    }
    match.scrollIntoView?.({ block: "nearest", behavior: "instant" });
    fireClick(match);
    await sleep(120);
    const shown = norm(box.innerText || box.textContent || box.value || "");
    const selected = match.getAttribute("aria-selected") === "true" || match.getAttribute("aria-checked") === "true";
    const ok = shown.includes(norm(match.innerText || match.textContent)) || selected || (input && norm(input.value).includes(want));
    return { ok: true, verdict: ok ? "confirmed" : "suspected_noop", value: clean(match.innerText || match.textContent), custom: true };
  }

  // What a click changed on the page: text that appeared (a "Load more" list, an error message, a
  // dialog). Reported with the action so the model knows the click worked even when the change is
  // off-screen, instead of calling it a no-op and clicking again.
  let changeWatch = null;
  function startChangeWatch(clicked) {
    try { changeWatch?.observer.disconnect(); } catch { /* ignore */ }
    const w = { added: [], chars: 0, nodes: 0, observer: null, clicked };
    const skip = (n) => n.closest?.("#__ua_ext_overlay, script, style, noscript, template");
    w.observer = new MutationObserver((records) => {
      for (const r of records) {
        for (const n of r.addedNodes) {
          const host = n.nodeType === 1 ? n : n.parentElement;
          if (!host || skip(host)) continue;
          w.nodes++;
          const t = String(n.nodeType === 1 ? n.innerText || n.textContent || "" : n.textContent || "").replace(/\s+/g, " ").trim();
          if (t && w.chars < 1200 && !w.added.includes(t)) {
            w.added.push(t.slice(0, 300));
            w.chars += Math.min(300, t.length);
          }
        }
      }
    });
    w.observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
    changeWatch = w;
    setTimeout(() => { if (changeWatch === w) { try { w.observer.disconnect(); } catch { /* ignore */ } } }, 6000);
  }
  function takeChanges() {
    const w = changeWatch;
    if (!w) return { ok: true, watched: false };
    try { w.observer.disconnect(); } catch { /* ignore */ }
    changeWatch = null;
    return { ok: true, watched: true, addedNodes: w.nodes, added: w.added.join(" | ").slice(0, 1200) };
  }

  async function locateElement(rawId) {
    const el = resolveEl(rawId);
    if (!el) return { ok: false, code: "STALE_REF", error: `STALE_REF: Element ${rawId} not found` };
    if (isPrivateInput(el)) {
      return { ok: false, code: "PRIVATE_FIELD", error: "Refused interacting with a password or payment field — user input required." };
    }
    if (await stillDisabled(el)) return { ok: false, code: "DISABLED", error: DISABLED_ERROR };
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const targetName = (labelFor(el) || clean(el.innerText) || rawId || "").slice(0, 28);
    await glideCursorToElement(el, targetName ? `Acting on ${targetName}` : "Agent acting");
    // Real input lands on page coordinates (offset for frames), and lands on whatever is on top:
    // never press on a cover (a cookie wall, an ad), say what it is instead.
    const aim = await aimAt(el, rectOf);
    if (aim.cover) {
      return { ok: false, code: "COVERED", error: `Not clicked: covered by ${aim.cover}. Close or dismiss that first, or scroll.` };
    }
    const cx = Math.round(aim.x);
    const cy = Math.round(aim.y);
    const intercepted = false;
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    return {
      ok: true,
      x: cx,
      y: cy,
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute("type") || "",
      intercepted,
      checked: typeof el.checked === "boolean" ? el.checked : null,
    };
  }

  function verifyElementValue(rawId, expectedText) {
    const el = resolveEl(rawId);
    if (!el) return { ok: false, verdict: "suspected_noop" };
    const actual = "value" in el ? String(el.value ?? "") : String(el.textContent ?? "");
    return {
      ok: true,
      actual: actual.slice(0, 140),
      verdict: actual.includes(String(expectedText ?? "")) ? "confirmed" : "suspected_noop",
    };
  }

  function copyCleanPageText({ scope = "auto", maxChars = 14000 } = {}) {
    // On AI chat pages (ChatGPT, Claude, Gemini), extract the LATEST assistant message cleanly
    const assistantSelectors = [
      '[data-message-author-role="assistant"]',
      '[data-testid^="conversation-turn-"] .markdown',
      '.assistant-message',
      '[data-role="assistant"]',
    ];
    if (scope === "assistant" || scope === "auto") {
      for (const sel of assistantSelectors) {
        const matches = Array.from(document.querySelectorAll(sel)).filter((n) => clean(n.innerText).length > 10);
        if (matches.length) {
          const latest = matches[matches.length - 1];
          const txt = String(latest.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
          return { ok: true, source: "assistant", chars: txt.length, text: txt.slice(0, maxChars), url: location.href, title: document.title };
        }
      }
    }
    const raw = extractFullUnrestrictedText(maxChars) || String(document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
    return { ok: true, source: "page", chars: raw.length, text: raw.slice(0, maxChars), url: location.href, title: document.title };
  }

  async function writeTextBypassingCopyLocks(text) {
    const str = String(text || "");
    if (!str) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch {
      /* fallback below when document unfocused or copy listeners block clipboard API */
    }
    // Temporary capture-phase shield neutralizes page `oncopy="return false"` listeners during execCommand('copy')
    const allowCopy = (e) => {
      e.stopImmediatePropagation();
    };
    window.addEventListener("copy", allowCopy, true);
    document.addEventListener("copy", allowCopy, true);
    const ta = document.createElement("textarea");
    ta.value = str;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;user-select:text !important;-webkit-user-select:text !important;";
    (document.body || document.documentElement).appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    } finally {
      ta.remove();
      window.removeEventListener("copy", allowCopy, true);
      document.removeEventListener("copy", allowCopy, true);
    }
    return ok;
  }

  function isAiStreamingActive() {
    return Boolean(
      document.querySelector(
        'button[data-testid="stop-button"], button[aria-label*="Stop generating" i], button[aria-label*="Stop streaming" i], button[aria-label="Stop" i], [data-streaming="true"], .result-streaming',
      ),
    );
  }

  function assistantTextLength() {
    const nodes = document.querySelectorAll('[data-message-author-role="assistant"], [data-role="assistant"], .assistant-message');
    if (nodes.length) {
      return clean(nodes[nodes.length - 1].innerText || "").length;
    }
    return clean(document.body?.innerText || "").length;
  }

  function waitForStreamingResponse({ timeoutMs = 45000, quietMs = 2000 } = {}) {
    return new Promise((resolve) => {
      const start = performance.now();
      const initialLen = assistantTextLength();
      let lastLen = initialLen;
      let sawGrowth = false;
      let quietSince = null;
      let finished = false;

      const finish = (reason) => {
        if (finished) return;
        finished = true;
        clearInterval(ticker);
        observer.disconnect();
        const elapsedMs = Math.round(performance.now() - start);
        if (pillLabel) pillLabel.textContent = "Response ready";
        const copied = copyCleanPageText({ scope: "auto", maxChars: 14000 });
        resolve({
          ok: true,
          verdict: "confirmed",
          reason,
          waitedMs: elapsedMs,
          chars: copied.chars,
          preview: copied.text.slice(0, 260),
          text: copied.text,
        });
      };

      const check = () => {
        const now = performance.now();
        const elapsedSec = Math.max(1, Math.round((now - start) / 1000));
        const curLen = assistantTextLength();
        const streaming = isAiStreamingActive();
        if (curLen !== lastLen) {
          if (curLen > initialLen + 15) sawGrowth = true;
          lastLen = curLen;
          quietSince = null;
        }
        if (pillLabel) {
          pillLabel.textContent = streaming
            ? `Waiting for reply (${elapsedSec}s)…`
            : sawGrowth
              ? `Finishing reply (${elapsedSec}s)…`
              : `Waiting for response (${elapsedSec}s)…`;
        }
        if (!streaming && (sawGrowth || now - start > 4500)) {
          if (quietSince === null) quietSince = now;
          if (now - quietSince >= quietMs) {
            finish(sawGrowth ? "stream_settled" : "page_settled");
            return;
          }
        }
        if (now - start >= timeoutMs) {
          finish("timeout");
        }
      };

      const observer = new MutationObserver(() => {
        check();
      });
      observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
      const ticker = setInterval(check, 350);
    });
  }

  function inspectElementMeta(rawId) {
    const el = resolveEl(rawId);
    if (!el) return { ok: false };
    return {
      ok: true,
      tag: el.tagName.toLowerCase(),
      type: (el.getAttribute("type") || "").toLowerCase(),
      role: (el.getAttribute("role") || "").toLowerCase(),
      label: labelFor(el),
      text: clean(el.innerText || el.value || ""),
    };
  }

  /**
   * Compute physical screen coordinates for a question/region bounding box so
   * Google Lens can drag a precision selection rectangle around it.
   */
  function computeScreenRect({ elementId = "", selector = "", textMatch = "", padding = 24 } = {}) {
    let target = null;
    if (elementId) {
      const el = resolveEl(elementId);
      if (el) {
        target = el.closest?.("fieldset, [role='group'], [role='radiogroup'], .question, [class*='question' i], article, section, form") || el;
      }
    }
    if (!target && selector) {
      try { target = document.querySelector(selector); } catch { /* ignore */ }
    }
    if (!target && textMatch) {
      const needle = clean(textMatch).toLowerCase();
      if (needle) {
        const candidates = document.querySelectorAll("fieldset, [role='group'], article, section, form, main, div, p, h1, h2, h3");
        let best = null;
        let bestArea = Infinity;
        for (const node of candidates) {
          if (node.closest?.("#__ua_ext_overlay") || node.closest?.("#__ua_ext_highlights")) continue;
          const txt = clean(node.innerText || "").toLowerCase();
          if (!txt || !txt.includes(needle)) continue;
          const r = node.getBoundingClientRect();
          if (r.width < 60 || r.height < 24) continue;
          const area = r.width * r.height;
          if (area < bestArea) {
            bestArea = area;
            best = node;
          }
        }
        target = best;
      }
    }
    if (!target) {
      // Auto-detect primary visible question / content block in the viewport
      const autoSelectors = [
        "fieldset", "[role='radiogroup']", "[role='group']", "[class*='question' i]",
        "main form", "form", "article", "main",
      ];
      for (const sel of autoSelectors) {
        const nodes = document.querySelectorAll(sel);
        for (const node of nodes) {
          const r = node.getBoundingClientRect();
          if (r.width >= 180 && r.height >= 60 && r.bottom > 60 && r.top < window.innerHeight - 40) {
            target = node;
            break;
          }
        }
        if (target) break;
      }
    }

    if (target) {
      const pre = target.getBoundingClientRect();
      if (pre.top < 20 || pre.bottom > window.innerHeight - 20) {
        target.scrollIntoView({ behavior: "instant", block: "center" });
      }
    }

    const dpr = Number(window.devicePixelRatio) || 1;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const pad = Math.max(8, Math.min(80, Number(padding) || 24));

    const r = target
      ? target.getBoundingClientRect()
      : { left: vw * 0.14, top: vh * 0.16, right: vw * 0.86, bottom: vh * 0.82, width: vw * 0.72, height: vh * 0.66 };

    const cssLeft = Math.max(10, r.left - pad);
    const cssTop = Math.max(10, r.top - pad);
    const cssRight = Math.min(vw - 10, r.right + pad);
    const cssBottom = Math.min(vh - 10, r.bottom + pad);

    // Accurate Chrome/Edge viewport-to-screen offset in CSS pixels, then scaled to physical pixels
    const sideBorder = Math.max(0, Math.round((window.outerWidth - vw) / 2));
    const chromeTop = Math.max(0, (window.outerHeight - vh) - sideBorder);
    const screenLeftCss = (window.screenX || 0) + sideBorder;
    const screenTopCss = (window.screenY || 0) + chromeTop;

    const x1 = Math.round((screenLeftCss + cssLeft) * dpr);
    const y1 = Math.round((screenTopCss + cssTop) * dpr);
    const x2 = Math.round((screenLeftCss + cssRight) * dpr);
    const y2 = Math.round((screenTopCss + cssBottom) * dpr);

    // Safe right-click margin near top-left of viewport (away from links/buttons)
    const safeX = Math.round((screenLeftCss + Math.max(18, Math.min(48, cssLeft * 0.5))) * dpr);
    const safeY = Math.round((screenTopCss + Math.max(24, Math.min(72, cssTop * 0.6))) * dpr);

    return {
      ok: true,
      x1,
      y1,
      x2,
      y2,
      safeX,
      safeY,
      dpr,
      viewport: { width: vw, height: vh },
      matchedTag: target ? target.tagName.toLowerCase() : "viewport",
      preview: clean(target?.innerText || "").slice(0, 180),
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    // A message that sat in the queue while the page was frozen (e.g. by a native dialog) must never
    // run late: the agent was already told it failed and may retry.
    if (message?.deadline && Date.now() > Number(message.deadline)) {
      sendResponse({
        ok: false,
        code: "EXPIRED",
        error: `Command ${message.type} expired before the page could run it (the page was blocked); it was NOT executed.`,
      });
      return false;
    }
    if (message?.type === "UA_PING") {
      // readyState and text size let the background tell when a still-"loading" page (ads, trackers)
      // is already readable.
      let textLen = 0;
      try { textLen = (document.body?.innerText || "").length; } catch { /* ignore */ }
      sendResponse({ ok: true, readyState: document.readyState, textLen, url: location.href, vw: window.innerWidth, vh: window.innerHeight });
      return false;
    }
    if (message?.type === "UA_OBSERVE") {
      sendResponse({ ok: true, observation: observePage() });
      return false;
    }
    if (message?.type === "UA_READ_PAGE") {
      sendResponse({ ok: true, page: readPageContent(message.offset, message.maxChars) });
      return false;
    }
    if (message?.type === "UA_HIGHLIGHT") {
      sendResponse(highlightOnScreen(message));
      return false;
    }
    if (message?.type === "UA_CLEAR_HIGHLIGHTS") {
      sendResponse(clearHighlights());
      return false;
    }
    if (message?.type === "UA_ACT") {
      const t0 = Date.now();
      stampAgentAction(message.action?.args || {});
      Promise.resolve(executeFastDomAction(message.action))
        .then((res) => sendResponse(withDialogs(res, t0)))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }
    if (message?.type === "UA_LOCATE") {
      Promise.resolve(locateElement(message.elementId))
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }
    if (message?.type === "UA_VERIFY_VALUE") {
      sendResponse(verifyElementValue(message.elementId, message.expectedText));
      return false;
    }
    if (message?.type === "UA_COPY_TEXT") {
      const copied = copyCleanPageText(message);
      if (message.toClipboard && copied?.ok && copied.text) {
        writeTextBypassingCopyLocks(copied.text)
          .then((clipboardOk) => sendResponse({ ...copied, clipboardOk }))
          .catch(() => sendResponse({ ...copied, clipboardOk: false }));
        return true;
      }
      sendResponse(copied);
      return false;
    }
    if (message?.type === "UA_INSPECT_ELEMENT") {
      sendResponse(inspectElementMeta(message.elementId));
      return false;
    }
    if (message?.type === "UA_COMPUTE_SCREEN_RECT") {
      sendResponse(computeScreenRect(message));
      return false;
    }
    if (message?.type === "UA_WAIT_RESPONSE") {
      waitForStreamingResponse(message)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }
    if (message?.type === "UA_OVERLAY_START") {
      ensureOverlay(message);
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "UA_PANEL_FOCUS") {
      panelFocused = Boolean(message.focused);
      syncOverlayVisibility();
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "UA_OVERLAY_STATE") {
      updateOverlayState(message.state, message.message);
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "UA_BATCH") {
      (async () => {
        const steps = Array.isArray(message.steps) ? message.steps : [];
        const results = [];
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          if (!step || typeof step !== "object") continue;
          const tool = String(step.tool || "").trim();
          const args = step.args && typeof step.args === "object" ? step.args : {};
          // Lets the service worker resume after this step if it navigates the page away.
          chrome.runtime.sendMessage({ type: "UA_BATCH_PROGRESS", started: i, results }).catch(() => {});
          if (tool === "page.wait") {
            if (args.text || args.selector || args.urlContains) {
              const timeoutMs = Math.max(100, Math.min(30000, Number(args.timeoutMs) || 8000));
              const w = await waitForPageCondition({ ...args, timeoutMs });
              const want = args.text ? `text "${args.text}"` : args.selector ? `selector ${args.selector}` : `URL containing "${args.urlContains}"`;
              results.push({
                step: i + 1,
                tool,
                ok: w.matched,
                matched: w.matched,
                waitedMs: w.waitedMs,
                ...(w.matched ? {} : { code: "WAIT_TIMEOUT", error: `Timed out after ${timeoutMs}ms waiting for ${want}` }),
              });
              if (!w.matched) {
                return { ok: false, failedStep: i + 1, error: `Step ${i + 1} (wait) failed: Timed out after ${timeoutMs}ms waiting for ${want}`, code: "WAIT_TIMEOUT", results, observation: observePage() };
              }
              continue;
            }
            const ms = Math.max(50, Math.min(8000, Number(args.ms) || 250));
            await sleep(ms);
            results.push({ step: i + 1, tool, ok: true, waitedMs: ms });
            continue;
          }
          const stepT0 = Date.now();
          stampAgentAction({ ...(message.dialog ? { dialog: message.dialog } : {}), ...args });
          const res = withDialogs(await executeFastDomAction({ tool, args: { ...args, fast: true } }), stepT0);
          results.push({ step: i + 1, tool, ...res });
          if (!res?.ok) {
            return { ok: false, failedStep: i + 1, error: `Step ${i + 1} (${tool}) failed: ${res?.error || res?.code || "unknown error"}`, ...(res?.code ? { code: res.code } : {}), results, observation: observePage() };
          }
          if (tool === "page.click" || tool === "page.press" || args.submit || res?.submitted) {
            await sleep(25);
            if (leavingPage) {
              // The page is unloading: stop here; the service worker resumes the remaining steps on the
              // new page. If the navigation gets cancelled, carry on after a short grace period.
              await sleep(4000);
              leavingPage = false;
            }
          }
        }
        return { ok: true, completedSteps: results.length, results, ...(message.skipObserve ? {} : { observation: observePage() }) };
      })()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }
    if (message?.type === "UA_CHECK_STREAM") {
      sendResponse({
        ok: true,
        streaming: isAiStreamingActive(),
        textLen: assistantTextLength(),
        hidden: Boolean(document.hidden),
      });
      return false;
    }
    if (message?.type === "UA_CHECK_CONDITION") {
      const wantText = clean(message.text || "").toLowerCase();
      const wantGone = clean(message.textGone || "").toLowerCase();
      const wantSelector = String(message.selector || "").trim();
      const wantHidden = Boolean(message.hidden);
      let matched = Boolean(wantSelector || wantText || wantGone);
      if (wantSelector) {
        try {
          const found = document.querySelector(wantSelector);
          if (wantHidden) {
            if (found) {
              const st = getComputedStyle(found);
              const r = found.getBoundingClientRect();
              if (st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0) matched = false;
            }
          } else if (!found) {
            matched = false;
          }
        } catch {
          matched = false;
        }
      }
      if (matched && (wantText || wantGone)) {
        const hay = clean(document.body?.innerText || "").toLowerCase();
        if (wantText && !hay.includes(wantText)) matched = false;
        if (wantGone && hay.includes(wantGone)) matched = false;
      }
      sendResponse({
        ok: true,
        matched,
        hidden: Boolean(document.hidden),
        ...(matched && message.includeObs ? { observation: observePage() } : {}),
      });
      return false;
    }
    if (message?.type === "UA_WAIT_CONDITION") {
      const wantText = clean(message.text || "").toLowerCase();
      const wantGone = clean(message.textGone || "").toLowerCase();
      const wantSelector = String(message.selector || "").trim();
      const wantHidden = Boolean(message.hidden);
      const timeoutMs = Math.max(250, Math.min(30000, Number(message.timeoutMs) || 8000));
      const quietMs = Math.max(80, Math.min(2000, Number(message.quietMs) || 250));
      const t0 = performance.now();
      const matchesNow = () => {
        if (wantSelector) {
          try {
            const found = document.querySelector(wantSelector);
            if (wantHidden) {
              if (found) {
                const st = getComputedStyle(found);
                const r = found.getBoundingClientRect();
                if (st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0) return false;
              }
            } else if (!found) {
              return false;
            }
          } catch {
            return false;
          }
        }
        if (wantText || wantGone) {
          const hay = clean(document.body?.innerText || "").toLowerCase();
          if (wantText && !hay.includes(wantText)) return false;
          if (wantGone && hay.includes(wantGone)) return false;
        }
        return Boolean(wantSelector || wantText || wantGone);
      };
      if (matchesNow()) {
        sendResponse({ ok: true, matched: true, waitedMs: 0, observation: observePage() });
        return false;
      }
      if (document.hidden) {
        sendResponse({ ok: true, matched: false, background: true, waitedMs: 0, observation: observePage() });
        return false;
      }
      let settled = false;
      let quietTimer = null;
      const finish = (matched) => {
        if (settled) return;
        settled = true;
        clearTimeout(maxTimer);
        clearTimeout(quietTimer);
        clearTimeout(checkTimer);
        observer.disconnect();
        sendResponse({ ok: true, matched, waitedMs: Math.round(performance.now() - t0), observation: observePage() });
      };
      // A text check reads the whole page (a layout): at most one every 100 ms on a busy page, and
      // always one after the last change so a match is never missed.
      let lastCheck = 0;
      let checkTimer = null;
      const checkSoon = () => {
        const wait = 100 - (performance.now() - lastCheck);
        if (wait <= 0) {
          lastCheck = performance.now();
          if (matchesNow()) finish(true);
        } else if (!checkTimer) {
          checkTimer = setTimeout(() => {
            checkTimer = null;
            if (settled) return;
            lastCheck = performance.now();
            if (matchesNow()) finish(true);
          }, wait);
        }
      };
      const observer = new MutationObserver(() => {
        if (wantText || wantSelector) {
          checkSoon();
        } else {
          clearTimeout(quietTimer);
          quietTimer = setTimeout(() => finish(true), quietMs);
        }
      });
      observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      const maxTimer = setTimeout(() => finish(false), timeoutMs);
      if (!wantText && !wantSelector) quietTimer = setTimeout(() => finish(true), quietMs + 150);
      return true;
    }
    if (message?.type === "UA_TAKE_CHANGES") {
      sendResponse(takeChanges());
      return false;
    }
    // Suggestions an autocomplete opened after typing (Google Flights' airports, a site search's
    // completions): the visible options, so the agent picks one before it moves on.
    if (message?.type === "UA_SUGGESTIONS") {
      const shownOpt = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < (window.innerHeight || 720);
      };
      // The list comes after the site fetches it (Google Flights: a few hundred ms): wait for it a little.
      (async () => {
        const deadline = Date.now() + Math.max(0, Math.min(2000, Number(message.waitMs) || 0));
        let opts = [];
        do {
          opts = [...document.querySelectorAll('[role="option"]')].filter(shownOpt);
          if (opts.length || Date.now() >= deadline) break;
          await sleep(120);
        } while (true);
        sendResponse({ count: opts.length, labels: opts.slice(0, 4).map((o) => clean(o.getAttribute("aria-label") || o.innerText || "").slice(0, 60)).filter(Boolean) });
      })();
      return true;
    }
    if (message?.type === "UA_WAIT_SETTLE") {
      // Never block on background-throttled renderer timers when tab is hidden;
      // background.js handles background settle timing inside the service worker!
      if (document.hidden) {
        sendResponse({ ok: true, mutated: false, background: true });
        return false;
      }
      const quietMs = Math.max(80, Math.min(600, Number(message.quietMs) || 120));
      const maxMs = Math.max(300, Math.min(2500, Number(message.maxMs) || 1400));
      let mutated = false;
      let settled = false;
      let quietTimer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(quietTimer);
        clearTimeout(maxTimer);
        observer.disconnect();
        sendResponse({ ok: true, mutated });
      };
      const observer = new MutationObserver((records) => {
        for (const r of records) {
          if (r.target?.closest?.("#__ua_ext_overlay") || r.target?.closest?.("#__ua_ext_highlights")) continue;
          mutated = true;
          clearTimeout(quietTimer);
          quietTimer = setTimeout(done, quietMs);
          break;
        }
      });
      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      const maxTimer = setTimeout(done, maxMs);
      quietTimer = setTimeout(done, quietMs + 160);
      return true;
    }
    if (message?.type === "UA_OVERLAY_STOP") {
      removeOverlay();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
})();
