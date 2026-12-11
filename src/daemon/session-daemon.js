import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAdapter } from "../adapters/index.js";
import { CdpDriver, launchChrome, resolveCdpWsUrl } from "../browser/cdp-driver.js";
import {
  buildIncrementalSnapshotText,
  diffBrowserSnapshots,
  findReboundElement,
  formatBrowserChanges,
  formatFormSummary,
  matchSemanticElement,
} from "../browser/changes.js";
import { judgeReadback } from "../browser/readback.js";
import { formatBrowserSnapshot, formatDesktopSnapshot, normalizeRef } from "../browser/snapshot.js";
import { appendSiteNote, getSiteNote, listSiteNotes, setSiteNote } from "../core/notes.js";
import { ToolRegistry } from "../core/tools.js";
import { createComputerUseTools } from "../os/computer-use.js";
import { closeSharedDexterImageMotor, warmSharedDexterImageMotor } from "../motor/dexter.js";

const SESSION_DIR = join(tmpdir(), "universal-cua-sessions");
const DAEMON_ENTRY = fileURLToPath(import.meta.url);
const WORKER_FILE = resolve(dirname(DAEMON_ENTRY), "../os/win32-uia-worker.ps1");

function currentCodeStamp() {
  try {
    return `${Math.floor(statSync(DAEMON_ENTRY).mtimeMs)}:${Math.floor(statSync(WORKER_FILE).mtimeMs)}`;
  } catch {
    return "0";
  }
}

export function sessionFilePath(session = "default") {
  const safe = String(session || "default").replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(SESSION_DIR, `${safe}.json`);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

/**
 * Persistent background session daemon (inspired by `agent-browser` + `agent-desktop`).
 * Keeps one Chrome instance + Product Adapter + Win32/UIA OS worker warm across CLI calls.
 */
export async function startDaemonServer({
  session = "default",
  product = "agate",
  headed = false,
  incognito = false,
  chromePath,
  cdpUrl = null,
  prewarm = false,
  allowOsInput = false,
  persistState = true,
} = {}) {
  const token = randomBytes(16).toString("hex");
  const computerUse = createComputerUseTools({ session });
  // A desktop session's first command is nearly always right behind the daemon's own start.
  if (allowOsInput) computerUse.worker.warm?.();
  // Pre-warm optional Dexter-1 0.8B silently in the background on persistent sessions so first visual click pays 0ms cold launch.
  if (persistState && process.env.AGATE_NO_DEXTER_PREWARM !== "1") void warmSharedDexterImageMotor();
  const osRegistry = new ToolRegistry({ allowOsInput: Boolean(allowOsInput) });
  osRegistry.registerAll(computerUse.tools);

  let chrome = null;
  let driver = null;
  let adapter = null;
  let browserInitPromise = null;
  let closing = false;
  let lastObs = null;
  let idleShutdownTimer = null;
  const IDLE_SHUTDOWN_MS = 5 * 60 * 1000;
  const refMeta = new Map();

  function touchIdleTimer() {
    if (!persistState || closing) return;
    clearTimeout(idleShutdownTimer);
    idleShutdownTimer = setTimeout(() => {
      void shutdown();
    }, IDLE_SHUTDOWN_MS);
    idleShutdownTimer.unref?.();
  }

  function rememberObservation(obs) {
    if (!obs) return;
    lastObs = obs;
    for (const el of obs.elements ?? []) {
      const id = normalizeRef(el.ref || el.id);
      if (!id) continue;
      refMeta.set(id, {
        role: el.role || (el.tag === "a" ? "link" : el.tag),
        name: el.label || el.text || el.placeholder || el.name || "",
      });
    }
  }

  function looksLikeRef(target) {
    return /^@?e\d+$/i.test(String(target ?? "").trim());
  }

  async function resolveElementRefOrSemantic(active, rawTarget, kind = "any", role = "") {
    const t = String(rawTarget ?? "").trim();
    if (looksLikeRef(t)) return normalizeRef(t);
    const obs = lastObs ?? (await active.adapter.observe({ includeScreenshot: false, includeAx: false, includeDomSnapshot: false }));
    rememberObservation(obs);
    let hit = matchSemanticElement(obs.elements, { kind, query: t, role });
    if (!hit) {
      const fresh = await active.adapter.observe({ includeScreenshot: false, includeAx: false, includeDomSnapshot: false });
      rememberObservation(fresh);
      hit = matchSemanticElement(fresh.elements, { kind, query: t, role });
    }
    if (!hit) {
      const err = new Error(`No interactive element matching "${t}"${role ? ` (role=${role})` : ""}`);
      err.code = "ELEMENT_NOT_FOUND";
      err.remedy = `snapshot -i --full`;
      throw err;
    }
    return normalizeRef(hit.ref || hit.id);
  }

  async function actWithRebindAndDelta(active, tool, args, { includeChanges = true } = {}) {
    const beforeObs = lastObs;
    let res = await active.adapter.act({ tool, args });
    let rebound = null;

    // SPA auto-rebind: if a ref went stale after redraw, match by (role, name)
    if (res?.ok === false && res?.code === "STALE_REF" && args?.elementId) {
      const staleId = normalizeRef(args.elementId);
      const meta = refMeta.get(staleId);
      if (meta) {
        const fresh = await active.adapter.observe({ includeScreenshot: false, includeAx: false, includeDomSnapshot: false });
        rememberObservation(fresh);
        const match = findReboundElement(meta, fresh.elements);
        if (match) {
          const newId = normalizeRef(match.ref || match.id);
          res = await active.adapter.act({ tool, args: { ...args, elementId: newId } });
          rebound = `@${staleId}→@${newId}`;
        }
      }
    }

    if (res?.ok !== false && includeChanges) {
      try {
        const afterObs = await active.adapter.observe({ includeScreenshot: false, includeAx: false, includeDomSnapshot: false });
        const diff = diffBrowserSnapshots(beforeObs, afterObs);
        rememberObservation(afterObs);
        res = {
          ...res,
          ...(rebound ? { rebound } : {}),
          changesText: formatBrowserChanges(diff, { maxLines: 16 }),
          url: afterObs.url,
        };
        if (tool === "page.type" && args?.elementId) {
          const id = normalizeRef(rebound ? rebound.split("→")[1] : args.elementId);
          const el = (afterObs.elements ?? []).find((e) => normalizeRef(e.ref || e.id) === id);
          if (el) {
            res.readback = judgeReadback(
              {
                tag: el.tag,
                type: el.type,
                value: el.value,
                secret: el.sensitive,
                hint: `${el.label || ""} ${el.name || ""} ${el.placeholder || ""}`,
              },
              args.text,
            );
          }
        }
      } catch {
        /* page may be mid-navigation */
      }
    } else if (rebound) {
      res = { ...res, rebound };
    }
    return res;
  }

  async function ensureBrowser() {
    if (adapter && driver) return { adapter, driver };
    if (browserInitPromise) return browserInitPromise;
    browserInitPromise = (async () => {
      if (cdpUrl) {
        const wsUrl = await resolveCdpWsUrl(cdpUrl);
        driver = await CdpDriver.connect(wsUrl);
      } else {
        chrome = await launchChrome({ chromePath, headless: !headed, incognito: Boolean(incognito) });
        driver = await CdpDriver.connect(chrome.wsUrl);
      }
      adapter = resolveAdapter(product, {
        driver,
        osWorker: computerUse.worker,
        allowOsInput: Boolean(allowOsInput),
      });
      return { adapter, driver };
    })().catch((err) => {
      browserInitPromise = null;
      throw err;
    });
    return browserInitPromise;
  }

  if (prewarm) {
    void ensureBrowser().catch(() => {});
  }

  async function shutdown() {
    if (closing) return;
    closing = true;
    clearTimeout(idleShutdownTimer);
    idleShutdownTimer = null;
    computerUse.worker?.close?.();
    await closeSharedDexterImageMotor().catch(() => {});
    await adapter?.close?.().catch(() => {});
    await chrome?.close?.().catch(() => {});
    if (persistState) {
      await rm(sessionFilePath(session), { force: true }).catch(() => {});
    }
    await new Promise((done) => server.close(() => done()));
  }

  async function dispatch(command, payload = {}) {
    if (command === "health") {
      return {
        ok: true,
        session,
        product,
        pid: process.pid,
        browserRunning: Boolean(driver && chrome),
      };
    }

    if (command === "close") {
      queueMicrotask(() => void shutdown());
      return { ok: true, closed: session };
    }

    if (command === "os") {
      const sub = payload.sub;
      const allowNow = Boolean(allowOsInput || payload.allowOsInput);
      osRegistry.allowOsInput = allowNow;

      const delivery = ["background", "foreground"].includes(payload.delivery) ? payload.delivery : "auto";
      const withOptionalSnapshot = async (actionRes, defaultApp = "") => {
        if (!payload.afterSnapshot || actionRes?.ok === false) return actionRes;
        const snapArgs = {
          // Pin readback to the window the action targeted ("@last"), never whatever app is in front.
          app: payload.afterSnapshot.app || defaultApp || "@last",
          query: payload.afterSnapshot.query || "",
          disableDiffing: Boolean(payload.afterSnapshot.disableDiffing),
          maxDepth: Number(payload.afterSnapshot.maxDepth ?? 5),
          maxNodes: Number(payload.afterSnapshot.maxNodes ?? 120),
        };
        let snap = await osRegistry.execute("os.snapshot", snapArgs);
        // Cold UWP/WinUI launch (Calculator, Notepad) may hydrate only its 6 TitleBar/System buttons initially — poll fast (160ms, then 260ms)
        if (actionRes?.launched && (!snap?.ok || (snap.elements?.length ?? 0) <= 8)) {
          for (const waitMs of [160, 260]) {
            await new Promise((r) => setTimeout(r, waitMs));
            snap = await osRegistry.execute("os.snapshot", snapArgs);
            if (snap?.ok && (snap.elements?.length ?? 0) > 8) break;
          }
        }
        return {
          ...actionRes,
          ...(snap?.foregroundRestored ? { foregroundRestored: true } : {}),
          snapshot: snap,
          text: snap.ok ? formatDesktopSnapshot(snap) : snap.error,
        };
      };

      if (sub === "windows") return osRegistry.execute("os.windows", {});
      if (sub === "clipboard") {
        return osRegistry.execute("os.clipboard", {
          action: payload.action ?? "get",
          text: payload.text ?? "",
        });
      }
      if (sub === "snapshot") {
        const snap = await osRegistry.execute("os.snapshot", payload.args ?? {});
        return {
          ...snap,
          text: snap.ok ? formatDesktopSnapshot(snap) : snap.error,
        };
      }
      if (sub === "scroll-collect" || sub === "scrollCollect") {
        return osRegistry.execute("os.scrollCollect", payload.args ?? payload);
      }
      if (sub === "wait") {
        return osRegistry.execute("os.wait", payload.args ?? payload);
      }
      if (sub === "overlay") {
        return computerUse.worker.call("overlay", {
          action: payload.action ?? "show",
          label: payload.label ?? "Agent is taking over",
        });
      }
      if (sub === "click") {
        const target = String(payload.target ?? "");
        const coords = target.match(/^(-?\d+),(-?\d+)$/);
        const res = coords
          ? await osRegistry.execute("os.click", {
              x: Number(coords[1]),
              y: Number(coords[2]),
              button: payload.button ?? "left",
            })
          : await osRegistry.execute("os.clickRef", { ref: target, delivery, ...(payload.app ? { app: payload.app } : {}) });
        return withOptionalSnapshot(res);
      }
      if (sub === "fill") {
        const res = await osRegistry.execute("os.fillRef", { ref: payload.ref, text: payload.text, delivery, ...(payload.app ? { app: payload.app } : {}) });
        return withOptionalSnapshot(res);
      }
      if (sub === "type") return withOptionalSnapshot(await osRegistry.execute("os.type", { text: payload.text, delivery }));
      if (sub === "paste") return withOptionalSnapshot(await osRegistry.execute("os.paste", { text: payload.text, delivery }));
      if (sub === "key") return withOptionalSnapshot(await osRegistry.execute("os.key", { key: payload.key, delivery }));
      if (sub === "hover") {
        const target = String(payload.target ?? "");
        const coords = target.match(/^(-?\d+),(-?\d+)$/);
        return osRegistry.execute(
          "os.hover",
          coords ? { x: Number(coords[1]), y: Number(coords[2]) } : { ref: target },
        );
      }
      if (sub === "drag") {
        return osRegistry.execute("os.drag", {
          x1: Number(payload.x1),
          y1: Number(payload.y1),
          x2: Number(payload.x2),
          y2: Number(payload.y2),
          steps: Number(payload.steps ?? 16),
        });
      }
      if (sub === "lens" || sub === "google-lens" || sub === "googleLens") {
        return osRegistry.execute("os.googleLens", {
          x1: Number(payload.x1),
          y1: Number(payload.y1),
          x2: Number(payload.x2),
          y2: Number(payload.y2),
          app: String(payload.app ?? ""),
          closePanel: payload.closePanel !== false,
          ...(payload.timeoutMs ? { timeoutMs: Number(payload.timeoutMs) } : {}),
          ...(payload.screenshotPath ? { screenshotPath: String(payload.screenshotPath) } : {}),
        });
      }
      if (sub === "stop") return osRegistry.execute("os.stop", { clear: Boolean(payload.clear) });
      if (sub === "visual" || sub === "visualAct") {
        return withOptionalSnapshot(
          await osRegistry.execute("os.visualAct", {
            instruction: String(payload.instruction ?? ""),
            ...(payload.app ? { app: String(payload.app) } : {}),
            ...(payload.mode ? { mode: String(payload.mode) } : {}),
          }),
          payload.app || "",
        );
      }
      if (sub === "scroll-to" || sub === "scrollTo") {
        return withOptionalSnapshot(await osRegistry.execute("os.scrollTo", { target: payload.target, ...(payload.app ? { app: payload.app } : {}) }));
      }
      if (sub === "scroll") {
        return osRegistry.execute("os.scroll", {
          x: Number(payload.x ?? 640),
          y: Number(payload.y ?? 450),
          dy: Number(payload.dy ?? 300),
        });
      }
      if (sub === "focus") {
        const res = await osRegistry.execute("os.focus", {
          title: payload.title,
          launchIfMissing: payload.launchIfMissing !== false,
        });
        return withOptionalSnapshot(res, payload.title);
      }
      if (sub === "launch") {
        const res = await osRegistry.execute("os.launch", {
          app: payload.app,
          ...(payload.title ? { title: payload.title } : {}),
        });
        return withOptionalSnapshot(res, payload.title || payload.app || "");
      }
      if (sub === "omnibox") {
        return osRegistry.execute("os.omnibox", {
          query: payload.query,
          ...(payload.app ? { app: payload.app } : {}),
          ...(payload.match ? { match: payload.match } : {}),
        });
      }
      if (sub === "batch") {
        const normalizedSteps = (Array.isArray(payload.steps) ? payload.steps : []).map((item) => {
          if (!Array.isArray(item)) return item;
          const [op, a, b, c] = item;
          // Text steps take the rest of the line ("expect Display is 48", "app Untitled - Paint").
          const rest = item.slice(1).map(String).join(" ").trim();
          if (op === "launch") return { op: "launch", app: a, ...(b ? { title: b } : {}) };
          if (op === "focus") return { op: "focus", title: rest };
          if (op === "app") return { op: "app", title: rest };
          if (op === "key") return { op: "key", key: a };
          if (op === "type") return { op: "type", text: rest };
          if (op === "paste") return { op: "paste", text: rest };
          if (op === "scroll-to" || op === "scrollTo") return { op: "scrollTo", target: rest };
          if (op === "scroll") return { op: "scroll", dy: Number(a ?? 300), x: Number(b ?? 640), y: Number(c ?? 450) };
          if (op === "click") {
            const coords = String(a ?? "").match(/^(-?\d+),(-?\d+)$/);
            if (coords) return { op: "click", x: Number(coords[1]), y: Number(coords[2]) };
            if (typeof a === "number" && typeof b === "number") return { op: "click", x: a, y: b };
            return { op: "clickRef", ref: a };
          }
          if (op === "clickRef") return { op: "clickRef", ref: a };
          if (op === "fill" || op === "fillRef") return { op: "fillRef", ref: a, text: b };
          if (op === "snapshot") {
            return {
              op: "snapshot",
              app: a ?? "",
              query: b ?? "",
              ...(c ? { maxNodes: Number(c) } : {}),
            };
          }
          if (op === "sleep" || (op === "wait" && (a === undefined || /^\d+$/.test(String(a))))) return { op: "wait", ms: Number(a ?? 150) };
          // wait <text> | wait window <title> | wait enabled <label>: a real UIA condition wait.
          if (op === "wait" && a === "window") return { op: "wait", windowTitle: b ?? "" };
          if (op === "wait" && a === "enabled") return { op: "wait", enabled: b ?? "" };
          // expect <text>: like wait, but a short check that the previous step had its effect.
          if (op === "expect") {
            const ms = item.length > 2 && /^\d+$/.test(String(item[item.length - 1])) ? Number(item[item.length - 1]) : 0;
            const text = ms ? item.slice(1, -1).map(String).join(" ") : rest;
            return { op: "wait", text, timeoutMs: ms || 3000 };
          }
          if (op === "wait") return { op: "wait", text: rest };
          if (op === "overlay") return { op: "overlay", action: a ?? "show", label: b ?? "" };
          return { op };
        });
        const res = await osRegistry.execute("os.batch", { steps: normalizedSteps, delivery });
        return withOptionalSnapshot(res);
      }
      if (sub === "minimize") return osRegistry.execute("os.minimize", { title: payload.title });
      if (sub === "restore") return osRegistry.execute("os.restore", { title: payload.title });
      if (sub === "frame") {
        return osRegistry.execute("os.setWindowFrame", {
          title: payload.title,
          x: Number(payload.x),
          y: Number(payload.y),
          width: Number(payload.width),
          height: Number(payload.height),
        });
      }
      if (sub === "screenshot") {
        return osRegistry.execute("os.screenshot", {
          ...(payload.app ? { app: payload.app } : {}),
          ...(payload.path ? { path: resolve(payload.path) } : {}),
        });
      }
      throw new Error(`Unknown os command "${sub}"`);
    }

    if (command === "notes") {
      const sub = payload.sub ?? "get";
      if (sub === "list") return { ok: true, notes: await listSiteNotes() };
      const targetUrl = payload.url || lastObs?.url || "";
      if (!targetUrl) {
        const err = new Error("No site/URL specified and no active page yet.");
        err.code = "NO_SITE";
        err.remedy = "Pass --site <domain> or run `open <url>` first";
        throw err;
      }
      if (sub === "get") {
        const note = await getSiteNote(targetUrl);
        return { ok: true, host: note?.host ?? targetUrl, text: note?.text ?? "" };
      }
      if (sub === "append") return appendSiteNote(targetUrl, payload.text);
      if (sub === "set") return setSiteNote(targetUrl, payload.text);
      throw new Error(`Unknown notes subcommand "${sub}" (use get, append, set, list)`);
    }

    const active = await ensureBrowser();
    switch (command) {
      case "open": {
        await active.driver.open(payload.url);
        if (payload.overlay !== false && typeof active.driver.installOverlay === "function") {
          const id = active.adapter.identity();
          await active.driver
            .installOverlay(() => {}, {
              variant: id.id,
              label: "Agent is taking over",
              blockInput: id.blockInput,
            })
            .catch(() => {});
        }
        const obs = await active.adapter.observe({
          includeScreenshot: false,
          includeAx: false,
          includeDomSnapshot: false,
        });
        rememberObservation(obs);
        const note = await getSiteNote(obs.url);
        const res = {
          ok: true,
          url: obs.url,
          title: obs.title,
          elements: obs.elements?.length ?? 0,
          product: active.adapter.identity().id,
          ...(note ? { notes: note.text } : {}),
        };
        if (payload.read) {
          res.text = obs.text;
        }
        return res;
      }
      case "snapshot": {
        const prevObs = lastObs;
        const obs = await active.adapter.observe({
          includeScreenshot: Boolean(payload.includeScreenshot),
          includeAx: Boolean(payload.includeAx),
          includeDomSnapshot: Boolean(payload.includeDomSnapshot),
        });
        rememberObservation(obs);
        const note = await getSiteNote(obs.url);
        const incremental =
          !payload.full && payload.diff !== false
            ? buildIncrementalSnapshotText(prevObs, obs)
            : null;
        let text =
          incremental ??
          formatBrowserSnapshot(obs, {
            interactiveOnly: payload.interactiveOnly !== false,
            includeText: payload.includeText !== false,
          });
        if (note && !incremental) {
          text = `# notes (${note.host})\n${note.text}\n\n${text}`;
        }
        return {
          ok: true,
          incremental: Boolean(incremental),
          perception: obs,
          text,
        };
      }
      case "form": {
        const obs = await active.adapter.observe({
          includeScreenshot: false,
          includeAx: false,
          includeDomSnapshot: false,
        });
        rememberObservation(obs);
        const summary = formatFormSummary(obs);
        return { ok: true, count: summary.fields.length, fields: summary.fields, text: summary.text };
      }
      case "read": {
        const selector = payload.selector ? String(payload.selector) : "";
        const includeNav = Boolean(payload.nav);
        const data = await active.driver.evaluate(
          `(() => {
            const sel = ${JSON.stringify(selector)};
            const includeNav = ${includeNav ? "true" : "false"};
            // <main>, or the page's only <article>: several articles are cards, not the content.
            const articles = document.querySelectorAll('article');
            const root = sel ? document.querySelector(sel) : (document.querySelector('main, [role="main"]') || (articles.length === 1 ? articles[0] : null) || document.body);
            if (!root) return { ok: false, error: 'Selector not found: ' + sel };
            const clone = root.cloneNode(true);
            if (!includeNav && !sel) {
              clone.querySelectorAll('nav, header, footer, script, style, noscript, #__agent_overlay_host').forEach((n) => n.remove());
            } else {
              clone.querySelectorAll('script, style, noscript, #__agent_overlay_host').forEach((n) => n.remove());
            }
            const text = (clone.innerText || clone.textContent || '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
            return { ok: true, url: location.href, title: document.title, text: text.slice(0, 16000) };
          })()`,
        );
        return data;
      }
      case "query": {
        const selector = String(payload.selector ?? "").trim();
        if (!selector) throw new Error("query requires a CSS selector");
        const fieldsSpec = String(payload.fields ?? "").trim();
        const data = await active.driver.evaluate(
          `(() => {
            const sel = ${JSON.stringify(selector)};
            const fieldsRaw = ${JSON.stringify(fieldsSpec)};
            const nodes = Array.from(document.querySelectorAll(sel)).slice(0, 120);
            const clean = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();
            if (!fieldsRaw) {
              const rows = nodes.map((el) => {
                if (el.tagName === 'TABLE') {
                  return Array.from(el.querySelectorAll('tr')).slice(0, 80).map((tr) =>
                    Array.from(tr.querySelectorAll('th,td')).map((c) => clean(c.innerText))
                  );
                }
                return clean(el.innerText).slice(0, 300);
              });
              return { ok: true, count: rows.length, rows };
            }
            const pairs = fieldsRaw.split(',').map((p) => p.trim()).filter(Boolean).map((p) => {
              const eq = p.indexOf('=');
              const key = eq > 0 ? p.slice(0, eq).trim() : p;
              const expr = eq > 0 ? p.slice(eq + 1).trim() : p;
              const at = expr.lastIndexOf('@');
              return at > 0 ? { key, sel: expr.slice(0, at), attr: expr.slice(at + 1) } : { key, sel: expr, attr: null };
            });
            const rows = nodes.map((node) => {
              const obj = {};
              for (const f of pairs) {
                const target = f.sel ? node.querySelector(f.sel) : node;
                obj[f.key] = !target ? '' : f.attr ? (target.getAttribute(f.attr) || '') : clean(target.innerText);
              }
              return obj;
            });
            return { ok: true, count: rows.length, rows };
          })()`,
        );
        return data;
      }
      case "links": {
        const pattern = String(payload.pattern ?? "").toLowerCase();
        const data = await active.driver.evaluate(
          `(() => {
            const pat = ${JSON.stringify(pattern)};
            const seen = new Set();
            const out = [];
            for (const a of document.querySelectorAll('a[href]')) {
              const href = a.href || a.getAttribute('href') || '';
              if (!href || href.startsWith('javascript:') || seen.has(href)) continue;
              const text = (a.innerText || a.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
              if (pat && !href.toLowerCase().includes(pat) && !text.toLowerCase().includes(pat)) continue;
              seen.add(href);
              out.push({ text, href });
              if (out.length >= 120) break;
            }
            return { ok: true, count: out.length, links: out };
          })()`,
        );
        return data;
      }
      case "find": {
        const kind = payload.kind ?? "any";
        const role = kind === "role" ? String(payload.query ?? "") : String(payload.role ?? "");
        const query = kind === "role" ? String(payload.name ?? "") : String(payload.query ?? "");
        const action = String(payload.action ?? "click").toLowerCase();
        const elementId = await resolveElementRefOrSemantic(active, query, kind, role);
        if (action === "click") return actWithRebindAndDelta(active, "page.click", { elementId }, { includeChanges: payload.changes !== false });
        if (action === "fill" || action === "type") {
          return actWithRebindAndDelta(
            active,
            "page.type",
            { elementId, text: String(payload.value ?? ""), clear: action === "fill", submit: Boolean(payload.submit) },
            { includeChanges: payload.changes !== false },
          );
        }
        if (action === "select") {
          return actWithRebindAndDelta(active, "page.select", { elementId, value: String(payload.value ?? "") }, { includeChanges: payload.changes !== false });
        }
        if (action === "hover") return active.adapter.act({ tool: "page.hover", args: { elementId } });
        if (action === "press") return actWithRebindAndDelta(active, "page.press", { key: String(payload.value || "Enter") }, { includeChanges: payload.changes !== false });
        throw new Error(`Unsupported find action "${action}"`);
      }
      case "hover": {
        const target = String(payload.target ?? "");
        const coords = target.match(/^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/);
        if (coords) {
          return active.adapter.act({ tool: "page.hover", args: { x: Number(coords[1]), y: Number(coords[2]) } });
        }
        const elementId = await resolveElementRefOrSemantic(active, target, "any");
        return active.adapter.act({ tool: "page.hover", args: { elementId } });
      }
      case "click": {
        const target = String(payload.target ?? "");
        const coords = target.match(/^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/);
        if (coords) {
          return actWithRebindAndDelta(
            active,
            "page.clickAt",
            { x: Number(coords[1]), y: Number(coords[2]), button: payload.button ?? "left" },
            { includeChanges: payload.changes !== false },
          );
        }
        const elementId = await resolveElementRefOrSemantic(active, target, "any");
        return actWithRebindAndDelta(active, "page.click", { elementId }, { includeChanges: payload.changes !== false });
      }
      case "fill": {
        const elementId = await resolveElementRefOrSemantic(active, payload.elementId, "label");
        return actWithRebindAndDelta(
          active,
          "page.type",
          {
            elementId,
            text: payload.text,
            clear: payload.clear !== false,
            submit: Boolean(payload.submit),
          },
          { includeChanges: payload.changes !== false },
        );
      }
      case "select": {
        const elementId = await resolveElementRefOrSemantic(active, payload.elementId, "label");
        return actWithRebindAndDelta(
          active,
          "page.select",
          { elementId, value: payload.value },
          { includeChanges: payload.changes !== false },
        );
      }
      case "upload": {
        const files = (Array.isArray(payload.files) ? payload.files : [payload.filePath])
          .filter(Boolean)
          .map((p) => resolve(String(p)));
        const elementId = payload.elementId
          ? await resolveElementRefOrSemantic(active, payload.elementId, "label").catch(() => payload.elementId)
          : "";
        return active.driver.uploadFile(elementId, files);
      }
      case "press":
        return actWithRebindAndDelta(active, "page.press", { key: payload.key }, { includeChanges: payload.changes !== false });
      case "scroll":
        return active.adapter.act({
          tool: "page.scroll",
          args: { dx: Number(payload.dx ?? 0), dy: Number(payload.dy ?? 600) },
        });
      case "get": {
        const obs = await active.adapter.observe({
          includeScreenshot: false,
          includeAx: false,
          includeDomSnapshot: false,
        });
        rememberObservation(obs);
        if (payload.what === "url") return { ok: true, url: obs.url };
        if (payload.what === "title") return { ok: true, title: obs.title };
        return { ok: true, text: obs.text };
      }
      case "wait-change": {
        return active.driver.waitForDomChange({
          timeoutMs: Number(payload.timeoutMs ?? 8000),
          settleMs: Number(payload.settleMs ?? 450),
        });
      }
      case "screenshot": {
        const inferredFmt = payload.format ?? (payload.path && /\.png$/i.test(payload.path) ? "png" : "jpeg");
        const shot = await active.adapter.screenshot({ format: inferredFmt, quality: 78, optimizeForSpeed: true });
        if (payload.path) {
          const outFile = resolve(payload.path);
          await mkdir(dirname(outFile), { recursive: true });
          await writeFile(outFile, Buffer.from(shot.data, "base64"));
          return { ok: true, path: outFile, format: shot.format, bytes: shot.bytes };
        }
        return shot;
      }
      case "wait": {
        const ms = Math.max(0, Math.min(30000, Number(payload.ms ?? 300)));
        await new Promise((r) => setTimeout(r, ms));
        return { ok: true, waitedMs: ms };
      }
      case "batch": {
        const steps = Array.isArray(payload.steps) ? payload.steps : [];
        const bail = payload.bail !== false;
        const results = [];
        for (const item of steps) {
          const [subCmd, ...rest] = Array.isArray(item) ? item : [item.command, item.payload];
          let subPayload = rest[0] && typeof rest[0] === "object" ? rest[0] : {};
          if (Array.isArray(item)) {
            if (subCmd === "open" || subCmd === "goto") subPayload = { url: rest[0], read: rest.includes("--read") };
            else if (subCmd === "click" || subCmd === "hover") subPayload = { target: rest[0], changes: false };
            else if (subCmd === "fill") subPayload = { elementId: rest[0], text: rest[1], submit: Boolean(rest[2]), changes: false };
            else if (subCmd === "select") subPayload = { elementId: rest[0], value: rest[1], changes: false };
            else if (subCmd === "press" || subCmd === "key") subPayload = { key: rest[0], changes: false };
            else if (subCmd === "scroll") subPayload = { dy: Number(rest[0] ?? 600), dx: Number(rest[1] ?? 0) };
            else if (subCmd === "wait") subPayload = { ms: Number(rest[0] ?? 300) };
            else if (subCmd === "screenshot" || subCmd === "shot") subPayload = { path: rest[0] };
            else if (subCmd === "snapshot" || subCmd === "snap") subPayload = { interactiveOnly: true, full: rest.includes("--full") };
            else if (subCmd === "read") subPayload = { selector: rest[0] === "-s" ? rest[1] : rest[0] || "" };
            else if (subCmd === "form") subPayload = {};
            else if (subCmd === "links") subPayload = { pattern: rest[0] || "" };
            else if (subCmd === "notes") subPayload = { sub: rest[0] || "get", text: rest.slice(1).join(" ") };
            else if (subCmd === "find") {
              const nameIdx = rest.indexOf("--name");
              const nameVal = nameIdx >= 0 ? rest[nameIdx + 1] : "";
              const cleaned = rest.filter((_, i) => i !== nameIdx && i !== nameIdx + 1);
              subPayload = { kind: cleaned[0], query: cleaned[1], action: cleaned[2] || "click", value: cleaned[3] || "", name: nameVal, changes: false };
            }
          }
          const canonical =
            subCmd === "goto" ? "open" : subCmd === "key" ? "press" : subCmd === "shot" ? "screenshot" : subCmd === "snap" ? "snapshot" : subCmd;
          const out = await dispatch(canonical, subPayload);
          results.push({ command: canonical, ...out });
          if (bail && out?.ok === false) break;
        }
        // Attach final compact post-batch delta
        let finalChanges = "";
        try {
          const before = lastObs;
          const after = await active.adapter.observe({ includeScreenshot: false, includeAx: false, includeDomSnapshot: false });
          finalChanges = formatBrowserChanges(diffBrowserSnapshots(before, after), { maxLines: 20 });
          rememberObservation(after);
        } catch {}
        return { ok: true, count: results.length, results, ...(finalChanges ? { changesText: finalChanges } : {}) };
      }
      case "visual-act": {
        const instruction = String(payload.instruction ?? "").trim();
        if (!instruction) throw new Error("visual-act requires an instruction");
        return active.adapter.act({ tool: "page.visualAct", args: { instruction } });
      }
      case "tabs": {
        const sub = payload.sub ?? "list";
        if (sub === "list") return active.adapter.act({ tool: "tabs.list", args: {} });
        if (sub === "open") return active.adapter.act({ tool: "tabs.open", args: { url: payload.url } });
        if (sub === "activate") {
          return active.adapter.act({ tool: "tabs.activate", args: { targetId: payload.targetId } });
        }
        if (sub === "close") {
          return active.adapter.act({ tool: "tabs.close", args: { targetId: payload.targetId } });
        }
        throw new Error(`Unknown tabs subcommand "${sub}"`);
      }
      default:
        throw new Error(`Unknown daemon command "${command}"`);
    }
  }

  const server = createServer(async (req, res) => {
    const cors = {
      "access-control-allow-origin": req.headers.origin || "*",
      "access-control-allow-headers": "content-type, authorization",
      "access-control-allow-methods": "POST, OPTIONS",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { ...cors, "content-type": "application/json" }).end(
        JSON.stringify({ ok: false, error: "Unauthorized" }),
      );
      return;
    }
    try {
      touchIdleTimer();
      const body = await readJsonBody(req);
      const result = await dispatch(body.command, body.payload ?? body.args ?? {});
      res.writeHead(200, { ...cors, "content-type": "application/json" }).end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(400, { ...cors, "content-type": "application/json" }).end(
        JSON.stringify({
          ok: false,
          error: error.message,
          code: error.code ?? "daemon_error",
          ...(error.remedy ? { remedy: error.remedy } : {}),
        }),
      );
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });

  const { port } = server.address();
  const state = {
    session,
    port,
    token,
    pid: process.pid,
    product,
    codeStamp: currentCodeStamp(),
    startedAt: Date.now(),
  };
  if (persistState) {
    await mkdir(SESSION_DIR, { recursive: true });
    await writeFile(sessionFilePath(session), JSON.stringify(state), "utf8");
    touchIdleTimer();
  }

  return {
    ...state,
    server,
    shutdown,
  };
}

async function readSessionState(session) {
  const file = sessionFilePath(session);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function sendDaemonRequest(state, command, payload = {}, timeoutMs = 30000) {
  const response = await fetch(`http://127.0.0.1:${state.port}/rpc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${state.token}`,
    },
    body: JSON.stringify({ command, payload }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await response.json();
  if (!response.ok || data?.ok === false) {
    const hint = data?.retry === "safe" ? " [retry: safe, nothing was changed]" : data?.retry === "check-first" ? " [check the field before retrying]" : data?.retry === "resume" ? " [retry only the failed step onward]" : "";
    const err = new Error((data?.error || `Daemon request failed (${response.status})`) + hint);
    err.code = data?.code ?? "daemon_error";
    if (data?.retry) err.retry = data.retry;
    if (data?.remedy) err.remedy = data.remedy;
    throw err;
  }
  return data;
}

function spawnDetachedDaemon({ session, product, headed, incognito, chromePath, cdpUrl, prewarm, allowOsInput }) {
  return new Promise((resolveReady, rejectReady) => {
    const args = [
      DAEMON_ENTRY,
      "--daemon",
      "--session",
      session,
      "--product",
      product,
      ...(headed ? ["--headed"] : []),
      ...(incognito ? ["--incognito"] : []),
      ...(chromePath ? ["--chrome", chromePath] : []),
      ...(cdpUrl ? ["--cdp-url", cdpUrl] : []),
      ...(prewarm ? ["--prewarm"] : []),
      ...(allowOsInput ? ["--allow-os-input"] : []),
    ];

    const child = spawn(process.execPath, args, {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let buf = "";
    let stderr = "";
    const timer = setTimeout(() => {
      cleanup();
      rejectReady(new Error(`Session daemon did not start within 15000ms: ${stderr}`));
    }, 15000);

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
      child.off("error", onError);
    };

    const onStdout = (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("{")) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.ready && msg.port && msg.token) {
            cleanup();
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.unref();
            resolveReady(msg);
            return;
          }
        } catch {
          /* ignore */
        }
      }
    };

    const onStderr = (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    };

    const onExit = (code) => {
      cleanup();
      rejectReady(new Error(`Session daemon exited early (code ${code}): ${stderr}`));
    };

    const onError = (err) => {
      cleanup();
      rejectReady(err);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

/** Send a command to a persistent session daemon, starting it lazily when allowed. */
export async function callSessionDaemon({
  session = "default",
  command,
  payload = {},
  autoStart = true,
  product = "agate",
  headed = false,
  incognito = false,
  chromePath,
  cdpUrl = null,
  allowOsInput = false,
} = {}) {
  let state = await readSessionState(session);
  if (state) {
    // A missing codeStamp means the daemon predates stamping (or was started
    // from old code), so it may hold a stale in-memory PowerShell worker.
    const staleCode = !state.codeStamp || state.codeStamp !== currentCodeStamp();
    if (staleCode && autoStart) {
      await sendDaemonRequest(state, "close", {}, 350).catch(() => {});
      await rm(sessionFilePath(session), { force: true }).catch(() => {});
      state = null;
    } else {
      // Fast path: send the actual command directly without burning a sequential /health round-trip
      // on every CLI call. Only if the connection is refused/reset (or the daemon is genuinely hung),
      // probe/respawn cleanly so warm `agate os` and browser CLI calls stay snappy.
      try {
        return await sendDaemonRequest(state, command, payload);
      } catch (err) {
        const msg = `${err?.name || ""} ${err?.message || ""} ${err?.cause?.code || ""}`;
        const connDead = /ECONNREFUSED|ECONNRESET|EPIPE|fetch failed|socket|connect/i.test(msg);
        const timedOut = /abort|timeout/i.test(msg);
        if (!connDead && !timedOut) throw err;
        // On a timeout, verify via health before replacing a live busy daemon
        let alive = false;
        let hung = timedOut;
        if (timedOut) {
          for (const waitMs of [600, 2500]) {
            try {
              await sendDaemonRequest(state, "health", {}, waitMs);
              alive = true;
              break;
            } catch (hErr) {
              const hTimedOut = /abort|timeout/i.test(`${hErr?.name || ""} ${hErr?.message || ""}`);
              if (!hTimedOut) break;
              hung = true;
            }
          }
        }
        if (alive) throw err;
        if (hung && state.pid) {
          try {
            process.kill(state.pid);
          } catch {}
        }
        state = null;
        await rm(sessionFilePath(session), { force: true }).catch(() => {});
      }
    }
  }

  if (!state) {
    if (command === "close") {
      return { ok: true, closed: session, alreadyClosed: true };
    }
    if (!autoStart) {
      throw new Error(`No active session "${session}". Run "open <url>" first.`);
    }
    const prewarm = command !== "os" && command !== "health" && command !== "close";
    state = await spawnDetachedDaemon({ session, product, headed, incognito, chromePath, cdpUrl, prewarm, allowOsInput });
  }

  return sendDaemonRequest(state, command, payload);
}

/* Direct entrypoint when spawned as a detached background daemon. */
if (process.argv.includes("--daemon")) {
  const argValue = (flag, fallback) => {
    const idx = process.argv.indexOf(flag);
    return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
  };
  startDaemonServer({
    session: argValue("--session", "default"),
    product: argValue("--product", "agate"),
    headed: process.argv.includes("--headed"),
    incognito: process.argv.includes("--incognito"),
    chromePath: argValue("--chrome", undefined),
    cdpUrl: argValue("--cdp-url", null),
    prewarm: process.argv.includes("--prewarm"),
    allowOsInput: process.argv.includes("--allow-os-input"),
    persistState: true,
  })
    .then((info) => {
      process.stdout.write(
        `${JSON.stringify({ ready: true, session: info.session, port: info.port, token: info.token, pid: info.pid })}\n`,
      );
    })
    .catch((err) => {
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    });
}
