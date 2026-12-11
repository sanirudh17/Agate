/**
 * Privacy-safe local Site Atlas & Domain Skills store
 * (inspired by OpenBase's Site Atlas and Browser-Use UI Harness's Domain Skills).
 *
 * Stores ONLY structural per-origin metadata in `~/.agate/site-atlas.json`:
 * - Affordances: durable CSS locators (id/name/role/type/autocomplete) confirmed by use.
 * - Limits: rate-limit pacing (Retry-After) seen on HTTP 429 responses.
 * - Domain skills: optional user-authored markdown hints in `~/.agate/domain-skills/<host>.md`.
 *
 * Trust & privacy invariants:
 * - Never stores page text, labels, typed values, query values, cookies, emails, tokens, or PII.
 * - Rejects any string matching secret/PII patterns before persisting.
 * - Entries decay in confidence on miss and expire automatically (30d affordances, 7d limits).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const AFFORDANCE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LIMIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const SECRET_OR_PII_RE =
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|eyJ[A-Za-z0-9_-]{8,}\.|(?:sk-|ghp_|gho_|AIza|AKIA|Bearer\s+)|\b\d{10,}\b|\b[0-9a-f]{24,}\b/i;

const SAFE_LOCATOR_RE = /^[a-z0-9#.\[\]="':_\-\s>+~*^$|()]{2,120}$/i;

export function defaultAtlasPath(homeDir = homedir()) {
  return join(homeDir, ".agate", "site-atlas.json");
}

export function defaultDomainSkillsDir(homeDir = homedir()) {
  return join(homeDir, ".agate", "domain-skills");
}

export function normalizeOrigin(urlOrOrigin) {
  try {
    const u = new URL(String(urlOrOrigin || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

export function isSafeStructureValue(value) {
  const s = String(value ?? "").trim();
  if (!s || s.length > 120) return false;
  if (SECRET_OR_PII_RE.test(s)) return false;
  return SAFE_LOCATOR_RE.test(s);
}

/**
 * Build a structure-only CSS locator from an element's structural attributes
 * (`id`, `name`, `type`, `role`, `autocomplete`). Never reads text, label, or value.
 */
export function buildStructuralLocator(el) {
  if (!el || typeof el !== "object") return null;
  const tag = String(el.tag || "").toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (!tag || tag === "uia") return null;
  const safeIdent = (v) => {
    const s = String(v ?? "").trim();
    if (!s || s.length > 48 || !/^[a-zA-Z][a-zA-Z0-9_:-]*$/.test(s)) return null;
    if (SECRET_OR_PII_RE.test(s)) return null;
    return s;
  };
  const name = safeIdent(el.name);
  if (name) return `${tag}[name="${name}"]`;
  const domId = safeIdent(el.domId);
  if (domId) return `#${domId}`;
  const ac = safeIdent(el.autocomplete);
  if (ac) return `${tag}[autocomplete="${ac}"]`;
  const type = safeIdent(el.type);
  const role = safeIdent(el.role);
  if (tag === "input" && type && type !== "password") return `input[type="${type}"]`;
  if (role) return `${tag}[role="${role}"]`;
  return null;
}

export class SiteAtlas {
  constructor({
    filePath = defaultAtlasPath(),
    skillsDir = defaultDomainSkillsDir(),
    nowFn = () => Date.now(),
  } = {}) {
    this.filePath = filePath;
    this.skillsDir = skillsDir;
    this.nowFn = nowFn;
    this.data = { version: 1, origins: {} };
    this.load();
  }

  load() {
    try {
      if (existsSync(this.filePath)) {
        const parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
        if (parsed && typeof parsed === "object" && parsed.origins && typeof parsed.origins === "object") {
          this.data = { version: 1, origins: parsed.origins };
          this.pruneExpired();
          return;
        }
      }
    } catch {
      /* corrupt or unreadable file — start fresh */
    }
    this.data = { version: 1, origins: {} };
  }

  save() {
    this.pruneExpired();
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
    } catch {
      /* read-only filesystem or permission error */
    }
  }

  pruneExpired() {
    const now = this.nowFn();
    for (const [origin, bucket] of Object.entries(this.data.origins)) {
      if (!bucket || typeof bucket !== "object") {
        delete this.data.origins[origin];
        continue;
      }
      if (bucket.affordances) {
        for (const [key, entry] of Object.entries(bucket.affordances)) {
          if (!entry || entry.expiresAt <= now || (entry.confidence ?? 0) < 0.2) {
            delete bucket.affordances[key];
          }
        }
      }
      if (bucket.limit && bucket.limit.expiresAt <= now) {
        delete bucket.limit;
      }
      const hasAff = bucket.affordances && Object.keys(bucket.affordances).length > 0;
      if (!hasAff && !bucket.limit) delete this.data.origins[origin];
    }
  }

  recordAffordance(urlOrOrigin, kind, locator, { used = false } = {}) {
    const origin = normalizeOrigin(urlOrOrigin);
    const safeKind = String(kind || "").toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!origin || !safeKind || !isSafeStructureValue(locator)) return null;
    const now = this.nowFn();
    const bucket = (this.data.origins[origin] ||= { affordances: {} });
    bucket.affordances ||= {};
    const prev = bucket.affordances[safeKind];
    const baseConf = used ? 0.8 : 0.5;
    const nextConf = prev
      ? Math.min(0.95, Math.max(prev.confidence, baseConf) + 0.05)
      : baseConf;
    const entry = {
      kind: safeKind,
      locator: String(locator).trim(),
      source: used ? "used" : prev?.source || "observed",
      confidence: Math.round(nextConf * 100) / 100,
      hits: (prev?.hits || 0) + 1,
      verifiedAt: now,
      expiresAt: now + AFFORDANCE_TTL_MS,
    };
    bucket.affordances[safeKind] = entry;
    this.save();
    return entry;
  }

  recordMiss(urlOrOrigin, kind) {
    const origin = normalizeOrigin(urlOrOrigin);
    const safeKind = String(kind || "").toLowerCase().replace(/[^a-z0-9_-]/g, "");
    const entry = origin ? this.data.origins[origin]?.affordances?.[safeKind] : null;
    if (!entry) return null;
    entry.confidence = Math.round(entry.confidence * 0.5 * 100) / 100;
    if (entry.confidence < 0.2) {
      delete this.data.origins[origin].affordances[safeKind];
    }
    this.save();
    return entry.confidence >= 0.2 ? entry : null;
  }

  recordRateLimit(urlOrOrigin, { retryAfterSec = 2 } = {}) {
    const origin = normalizeOrigin(urlOrOrigin);
    if (!origin) return null;
    const now = this.nowFn();
    const bucket = (this.data.origins[origin] ||= { affordances: {} });
    const prev = bucket.limit;
    const sec = Math.max(1, Math.min(300, Math.round(Number(retryAfterSec) || 2)));
    bucket.limit = {
      hits: (prev?.hits || 0) + 1,
      retryAfterSec: Math.max(prev?.retryAfterSec || 0, sec),
      verifiedAt: now,
      expiresAt: now + LIMIT_TTL_MS,
    };
    this.save();
    return bucket.limit;
  }

  /** Inspect an observation and passively learn safe search affordances or rate limits. */
  observePage(observation) {
    const url = observation?.url;
    const origin = normalizeOrigin(url);
    if (!origin) return;
    if (observation?.verdict?.kind === "rate_limited") {
      this.recordRateLimit(origin, { retryAfterSec: observation.verdict.retryAfterSec || 2 });
      return;
    }
    const elements = Array.isArray(observation?.elements) ? observation.elements : [];
    const searchEl = elements.find(
      (el) =>
        el &&
        !el.disabled &&
        (String(el.type || "").toLowerCase() === "search" ||
          String(el.role || "").toLowerCase() === "searchbox"),
    );
    if (searchEl) {
      const loc = buildStructuralLocator(searchEl);
      if (loc) this.recordAffordance(origin, "search", loc, { used: false });
    }
  }

  getOrigin(urlOrOrigin) {
    this.pruneExpired();
    const origin = normalizeOrigin(urlOrOrigin);
    if (!origin) return null;
    return this.data.origins[origin] || null;
  }

  listOrigins() {
    this.pruneExpired();
    return Object.entries(this.data.origins).map(([origin, bucket]) => ({
      origin,
      affordances: Object.values(bucket.affordances || {}),
      limit: bucket.limit || null,
    }));
  }

  clearOrigin(urlOrOrigin = null) {
    if (!urlOrOrigin) {
      const count = Object.keys(this.data.origins).length;
      this.data.origins = {};
      this.save();
      return { deleted: count };
    }
    const origin = normalizeOrigin(urlOrOrigin);
    if (!origin || !this.data.origins[origin]) return { deleted: 0 };
    delete this.data.origins[origin];
    this.save();
    return { deleted: 1 };
  }

  /**
   * Read an optional user/agent-authored domain skill from `~/.agate/domain-skills/<host>.md`
   * (inspired by Browser-Use UI Harness's `domain-skills/`).
   */
  readDomainSkill(urlOrOrigin) {
    const origin = normalizeOrigin(urlOrOrigin);
    if (!origin) return null;
    try {
      const host = new URL(origin).hostname.replace(/^www\./i, "").toLowerCase();
      if (!/^[a-z0-9.-]+$/.test(host)) return null;
      const candidates = [
        join(this.skillsDir, `${host}.md`),
        join(this.skillsDir, host.split(".")[0], "SKILL.md"),
      ];
      for (const file of candidates) {
        if (existsSync(file)) {
          const text = readFileSync(file, "utf8").trim();
          if (text) return { host, file, excerpt: text.slice(0, 600) };
        }
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  /**
   * Format a compact (<=4 lines) prompt hint for the current URL, combining learned
   * structural affordances, rate-limit pacing, and any local domain skill.
   */
  formatPromptLines(urlOrOrigin) {
    const origin = normalizeOrigin(urlOrOrigin);
    if (!origin) return [];
    const lines = [];
    const entry = this.getOrigin(origin);
    if (entry) {
      const affs = Object.values(entry.affordances || {})
        .sort((a, b) => (b.confidence || 0) - (a.confidence || 0))
        .slice(0, 3);
      for (const a of affs) {
        lines.push(`- ${a.kind}: ${a.locator} (${a.source}, conf=${a.confidence})`);
      }
      if (entry.limit) {
        lines.push(`- pacing: HTTP 429 seen ${entry.limit.hits}x; keep ~${entry.limit.retryAfterSec}s between loads`);
      }
    }
    const skill = this.readDomainSkill(origin);
    if (skill) {
      lines.push(`- domain skill (${skill.host}): ${skill.excerpt.replace(/\s+/g, " ").slice(0, 260)}`);
    }
    if (!lines.length) return [];
    return [`SITE ATLAS (${origin}):`, ...lines.slice(0, 4)];
  }
}
