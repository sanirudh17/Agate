// `agate install | update | uninstall | version`: one-command setup that works from `npx`.
//
// install copies Agate into a stable home (~/.agate/app, so the extension folder and the MCP command
// keep their paths across updates), puts an `agate` command on PATH (next to npm's global commands),
// installs the skill into the coding agents found on this machine, and registers the Agate MCP server
// with them. Everything it adds is listed in ~/.agate/install.json, and uninstall removes exactly that:
// never an entry, shim or skill it did not create. The user's data in ~/.agate (notes, browser state)
// stays unless uninstall is given --purge.
//
// No dependencies. Every path and external command is injectable, so tests run on a temporary home.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "@sanirudh17/agate";
export const GITHUB_SOURCE = "github:sanirudh17/Agate";
const GITHUB_PACKAGE_JSON = "https://raw.githubusercontent.com/sanirudh17/Agate/main/package.json";
const MARKER = "agate-installer";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Run a command; never throws. Windows needs a shell to find .cmd shims (npm, claude, codex). */
function defaultRun(cmd, args, opts = {}) {
  const win = process.platform === "win32";
  const quote = (v) => (/[\s"]/.test(v) ? `"${String(v).replace(/"/g, '\\"')}"` : String(v));
  const r = win
    ? spawnSync([cmd, ...args].map(quote).join(" "), { shell: true, encoding: "utf8", windowsHide: true, timeout: opts.timeout ?? 60000, stdio: opts.inherit ? "inherit" : "pipe" })
    : spawnSync(cmd, args, { encoding: "utf8", timeout: opts.timeout ?? 60000, stdio: opts.inherit ? "inherit" : "pipe" });
  return { code: r.status ?? (r.error ? 127 : 1), stdout: String(r.stdout || ""), stderr: String(r.stderr || ""), error: r.error };
}

export function resolveContext(overrides = {}) {
  const home = overrides.home ?? homedir();
  const platform = overrides.platform ?? process.platform;
  const agateHome = overrides.agateHome ?? process.env.AGATE_HOME ?? join(home, ".agate");
  const run = overrides.run ?? defaultRun;
  return {
    home,
    platform,
    agateHome,
    appDir: join(agateHome, "app"),
    manifestPath: join(agateHome, "install.json"),
    run,
    log: overrides.log ?? ((line) => console.log(line)),
    deferDelete: overrides.deferDelete ?? ((file) => {
      // Verbatim: Node would escape the inner quotes as \" which cmd does not read.
      const child = spawn("cmd.exe", ["/d", "/s", "/c", `"ping -n 3 127.0.0.1 >nul & del /f /q "${file}""`], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      child.unref();
    }),
    fromDir: overrides.fromDir ?? REPO_ROOT,
    binDir: overrides.binDir ?? process.env.AGATE_BIN_DIR ?? null,
    has: overrides.has ?? ((cmd) => {
      const r = run(platform === "win32" ? "where" : "which", [cmd], { timeout: 10000 });
      return r.code === 0 && r.stdout.trim().length > 0;
    }),
  };
}

export function readManifest(ctx) {
  try {
    return JSON.parse(readFileSync(ctx.manifestPath, "utf8"));
  } catch {
    return null;
  }
}

function writeManifest(ctx, manifest) {
  mkdirSync(ctx.agateHome, { recursive: true });
  writeFileSync(ctx.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

export function packageVersion(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** -1, 0 or 1, comparing dotted numeric versions ("1.10.0" > "1.9.3"). */
export function compareVersions(a, b) {
  const pa = String(a || "0").split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b || "0").split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

function samePath(a, b) {
  try {
    return realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase();
  } catch {
    return resolve(a).toLowerCase() === resolve(b).toLowerCase();
  }
}

/** Copy the package into ~/.agate/app: a fresh copy beside it, then swapped in. */
function copyApp(ctx) {
  if (samePath(ctx.fromDir, ctx.appDir)) return "already in place";
  const pkg = JSON.parse(readFileSync(join(ctx.fromDir, "package.json"), "utf8"));
  const entries = [...new Set(["package.json", ...(pkg.files || ["src/", "extension/", "skill/"])])].map((e) => e.replace(/\/$/, ""));
  const next = `${ctx.appDir}.next`;
  rmSync(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true });
  for (const e of entries) {
    const src = join(ctx.fromDir, e);
    if (existsSync(src)) cpSync(src, join(next, e), { recursive: true });
  }
  if (!existsSync(ctx.appDir)) {
    renameSync(next, ctx.appDir);
    return "copied";
  }
  // Swap. A running bridge or a loaded extension can hold the folder on Windows: then copy over it in
  // place (the extension keeps its path either way) and drop files the new version no longer has.
  const prev = `${ctx.appDir}.prev`;
  rmSync(prev, { recursive: true, force: true });
  try {
    renameSync(ctx.appDir, prev);
    renameSync(next, ctx.appDir);
    rmSync(prev, { recursive: true, force: true, maxRetries: 3 });
    return "replaced";
  } catch {
    if (!existsSync(ctx.appDir) && existsSync(prev)) renameSync(prev, ctx.appDir);
    for (const e of entries) {
      rmSync(join(ctx.appDir, e), { recursive: true, force: true, maxRetries: 3 });
      if (existsSync(join(next, e))) cpSync(join(next, e), join(ctx.appDir, e), { recursive: true });
    }
    rmSync(next, { recursive: true, force: true });
    return "updated in place";
  }
}

/** Where npm puts global commands (on PATH for anyone who has Node): the prefix on Windows, prefix/bin elsewhere. */
function globalBinDir(ctx) {
  if (ctx.binDir) return ctx.binDir;
  const r = ctx.run("npm", ["prefix", "-g"], { timeout: 30000 });
  const prefix = r.code === 0 ? r.stdout.trim().split(/\r?\n/).pop() : "";
  if (!prefix) return null;
  return ctx.platform === "win32" ? prefix : join(prefix, "bin");
}

function shimFiles(ctx, cli) {
  const fwd = cli.replace(/\\/g, "/");
  if (ctx.platform === "win32") {
    return {
      "agate.cmd": `@echo off\r\nrem ${MARKER}\r\nnode "${cli}" %*\r\n`,
      "agate.ps1": `# ${MARKER}\r\n& node "${cli}" @args\r\nexit $LASTEXITCODE\r\n`,
      agate: `#!/bin/sh\n# ${MARKER}\nexec node "${fwd}" "$@"\n`,
    };
  }
  return { agate: `#!/bin/sh\n# ${MARKER}\nexec node "${fwd}" "$@"\n` };
}

function installShims(ctx, { force }) {
  const bin = globalBinDir(ctx);
  if (!bin) return { added: [], skipped: [], note: "npm's global folder not found: run Agate with `node ~/.agate/app/src/cli.js`" };
  const cli = join(ctx.appDir, "src", "cli.js");
  const added = [];
  const skipped = [];
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(shimFiles(ctx, cli))) {
    const path = join(bin, name);
    if (existsSync(path) && !readFileSync(path, "utf8").includes(MARKER) && !force) {
      skipped.push(path);
      continue;
    }
    writeFileSync(path, body);
    if (ctx.platform !== "win32" || name === "agate") {
      try { chmodSync(path, 0o755); } catch { /* Windows ignores modes */ }
    }
    added.push(path);
  }
  return { added, skipped, bin };
}

/** The skill goes to each agent whose home exists; ~/.agents (shared by OpenCode, Antigravity and others) always. */
function skillTargets(ctx) {
  const t = [join(ctx.home, ".agents", "skills", "agate")];
  if (existsSync(join(ctx.home, ".claude"))) t.push(join(ctx.home, ".claude", "skills", "agate"));
  if (existsSync(join(ctx.home, ".codex"))) t.push(join(ctx.home, ".codex", "skills", "agate"));
  return t;
}

function installSkills(ctx) {
  const src = join(ctx.appDir, "skill", "SKILL.md");
  if (!existsSync(src)) return [];
  const added = [];
  for (const dir of skillTargets(ctx)) {
    mkdirSync(dir, { recursive: true });
    cpSync(src, join(dir, "SKILL.md"));
    added.push(dir);
  }
  return added;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonWithBackup(path, data) {
  if (existsSync(path)) cpSync(path, `${path}.agate-backup`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Register `agate` (node <app>/src/cli.js mcp) with each agent found. An existing `agate` entry is the
 * user's: left as it is and not recorded, so uninstall never removes it.
 */
function registerMcp(ctx) {
  const cli = join(ctx.appDir, "src", "cli.js");
  const out = [];
  if (ctx.has("claude")) {
    const exists = ctx.run("claude", ["mcp", "get", "agate"], { timeout: 30000 }).code === 0;
    if (exists) out.push({ agent: "claude", status: "kept existing" });
    else {
      const r = ctx.run("claude", ["mcp", "add", "--scope", "user", "agate", "--", "node", cli, "mcp"], { timeout: 30000 });
      out.push({ agent: "claude", status: r.code === 0 ? "added" : `failed: ${(r.stderr || r.stdout).trim().slice(0, 160)}`, how: "cli" });
    }
  }
  if (ctx.has("codex")) {
    const exists = ctx.run("codex", ["mcp", "get", "agate"], { timeout: 30000 }).code === 0;
    if (exists) out.push({ agent: "codex", status: "kept existing" });
    else {
      const r = ctx.run("codex", ["mcp", "add", "agate", "--", "node", cli, "mcp"], { timeout: 30000 });
      out.push({ agent: "codex", status: r.code === 0 ? "added" : `failed: ${(r.stderr || r.stdout).trim().slice(0, 160)}`, how: "cli" });
    }
  }
  const opencodeCfg = join(ctx.home, ".config", "opencode", "opencode.json");
  if (existsSync(opencodeCfg) || ctx.has("opencode")) {
    const cfg = existsSync(opencodeCfg) ? readJson(opencodeCfg) : {};
    if (!cfg) out.push({ agent: "opencode", status: "skipped: opencode.json is not plain JSON" });
    else if (cfg.mcp?.agate) out.push({ agent: "opencode", status: "kept existing" });
    else {
      cfg.mcp = { ...(cfg.mcp || {}), agate: { type: "local", command: ["node", cli, "mcp"], enabled: true } };
      writeJsonWithBackup(opencodeCfg, cfg);
      out.push({ agent: "opencode", status: "added", how: "json", path: opencodeCfg, key: "mcp" });
    }
  }
  const geminiCfg = join(ctx.home, ".gemini", "settings.json");
  if (existsSync(geminiCfg)) {
    const cfg = readJson(geminiCfg);
    if (!cfg) out.push({ agent: "gemini", status: "skipped: settings.json is not plain JSON" });
    else if (cfg.mcpServers?.agate) out.push({ agent: "gemini", status: "kept existing" });
    else {
      cfg.mcpServers = { ...(cfg.mcpServers || {}), agate: { command: "node", args: [cli, "mcp"] } };
      writeJsonWithBackup(geminiCfg, cfg);
      out.push({ agent: "gemini", status: "added", how: "json", path: geminiCfg, key: "mcpServers" });
    }
  }
  return out;
}

export function install(overrides = {}, { force = false, skill = true, mcp = true, source = null } = {}) {
  const ctx = resolveContext(overrides);
  const version = packageVersion(ctx.fromDir);
  const before = readManifest(ctx);
  mkdirSync(ctx.agateHome, { recursive: true });
  const copied = copyApp(ctx);
  const shims = installShims(ctx, { force });
  const skills = skill ? installSkills(ctx) : [];
  // MCP entries recorded by an earlier install stay recorded (they are still ours) even when this run
  // finds them in place and keeps them.
  const mcpNow = mcp ? registerMcp(ctx) : [];
  const owned = [...(before?.mcp || []).filter((m) => m.status === "added"), ...mcpNow.filter((m) => m.status === "added")];
  const manifest = {
    version,
    installedAt: new Date().toISOString(),
    source: source || before?.source || null,
    app: ctx.appDir,
    shims: [...new Set([...(before?.shims || []), ...shims.added])],
    skills: [...new Set([...(before?.skills || []), ...skills])],
    mcp: owned.filter((m, i) => owned.findIndex((x) => x.agent === m.agent) === i),
  };
  writeManifest(ctx, manifest);

  const L = ctx.log;
  L(`Agate ${version} installed in ${ctx.appDir} (${copied}).`);
  if (shims.added.length) L(`  Command: agate (${shims.bin})`);
  for (const s of shims.skipped || []) L(`  Kept your existing ${s} (not made by this installer; use --force to replace it).`);
  if (shims.note) L(`  ${shims.note}`);
  if (skills.length) L(`  Skill: ${skills.join(", ")}`);
  for (const m of mcpNow) L(`  MCP for ${m.agent}: ${m.status}`);
  L("");
  L("Browser extension (once): open edge://extensions or chrome://extensions, turn on Developer mode,");
  L(`  click "Load unpacked" and choose: ${join(ctx.appDir, "extension")}`);
  L("Then start the bridge: agate bridge     Update later: agate update     Remove: agate uninstall");
  L("Optional local visual-motor model (Dexter-1 0.8B for canvas/pixel UI, ~9 GB GPU add-on): agate model add dexter");
  return { ctx, manifest, copied, shims, skills, mcp: mcpNow };
}

export function uninstall(overrides = {}, { purge = false } = {}) {
  const ctx = resolveContext(overrides);
  const m = readManifest(ctx);
  const L = ctx.log;
  if (!m) {
    L(`Nothing to remove: no install record in ${ctx.manifestPath}.`);
    return { removed: [] };
  }
  const removed = [];
  for (const entry of m.mcp || []) {
    if (entry.how === "cli" && entry.agent === "claude") {
      if (ctx.run("claude", ["mcp", "remove", "--scope", "user", "agate"], { timeout: 30000 }).code === 0) removed.push("claude MCP");
    } else if (entry.how === "cli" && entry.agent === "codex") {
      if (ctx.run("codex", ["mcp", "remove", "agate"], { timeout: 30000 }).code === 0) removed.push("codex MCP");
    } else if (entry.how === "json" && entry.path) {
      const cfg = readJson(entry.path);
      if (cfg?.[entry.key]?.agate) {
        delete cfg[entry.key].agate;
        writeJsonWithBackup(entry.path, cfg);
        removed.push(`${entry.agent} MCP`);
      }
    }
  }
  for (const dir of m.skills || []) {
    rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  for (const shim of m.shims || []) {
    if (existsSync(shim) && readFileSync(shim, "utf8").includes(MARKER)) {
      // agate.cmd is the batch file running this very command: cmd reads it again after node exits
      // ("The batch file cannot be found"), so it goes a moment later, from a separate process.
      if (ctx.platform === "win32" && /\.cmd$/i.test(shim)) ctx.deferDelete(shim);
      else rmSync(shim, { force: true });
      removed.push(shim);
    }
  }
  rmSync(ctx.appDir, { recursive: true, force: true, maxRetries: 3 });
  removed.push(ctx.appDir);
  if (purge) {
    rmSync(ctx.agateHome, { recursive: true, force: true, maxRetries: 3 });
    removed.push(ctx.agateHome);
  } else {
    rmSync(ctx.manifestPath, { force: true });
  }
  L(`Agate removed: ${removed.length} items.${purge ? "" : ` Your notes and settings stay in ${ctx.agateHome} (agate uninstall --purge removes them).`}`);
  L("Remove the browser extension yourself: edge://extensions (or chrome://extensions) -> Agate -> Remove.");
  return { removed };
}

/** The newest published version and where to get it: compares npm and GitHub main, preferring the higher version (npm on tie). */
export async function latestRelease(overrides = {}) {
  const ctx = resolveContext(overrides);
  const r = ctx.run("npm", ["view", PACKAGE_NAME, "version"], { timeout: 30000 });
  const v = r.code === 0 ? r.stdout.trim().split(/\r?\n/).pop() : "";
  const npmRel = /^\d+\.\d+/.test(v) ? { version: v, source: `${PACKAGE_NAME}@${v}` } : null;

  // Check GitHub main too unless this is an isolated unit test with mocked `run` and no `fetch` override.
  const shouldCheckGithub = Boolean(overrides.fetch) || !overrides.run || !npmRel;
  let ghRel = null;
  if (shouldCheckGithub) {
    const fetcher = overrides.fetch ?? globalThis.fetch;
    const url = overrides.fetch ? GITHUB_PACKAGE_JSON : `${GITHUB_PACKAGE_JSON}?t=${Date.now()}`;
    try {
      const res = await fetcher(url, { signal: AbortSignal.timeout(15000), headers: { "Cache-Control": "no-cache" } });
      if (res?.ok !== false) {
        const pkg = await res.json();
        if (pkg?.version && /^\d+\.\d+/.test(String(pkg.version))) {
          ghRel = { version: String(pkg.version), source: GITHUB_SOURCE };
        }
      }
    } catch {
      /* offline */
    }
  }

  if (npmRel && ghRel) {
    return compareVersions(ghRel.version, npmRel.version) > 0 ? ghRel : npmRel;
  }
  return npmRel || ghRel;
}

export async function update(overrides = {}, { force = false, check = false } = {}) {
  const ctx = resolveContext(overrides);
  const L = ctx.log;
  const current = readManifest(ctx)?.version || packageVersion(ctx.fromDir);
  const latest = await latestRelease(overrides);
  if (!latest) {
    L("Could not reach npm or GitHub to check for an update.");
    return { updated: false, current };
  }
  if (compareVersions(latest.version, current) <= 0 && !force) {
    L(`Agate ${current} is up to date.`);
    return { updated: false, current, latest: latest.version };
  }
  if (check) {
    L(`Agate ${latest.version} is available (you have ${current}). Run: agate update`);
    return { updated: false, current, latest: latest.version };
  }
  L(`Updating Agate ${current} -> ${latest.version} from ${latest.source}…`);
  const r = ctx.run("npx", ["-y", latest.source, "install", "--source", latest.source], { timeout: 600000, inherit: true });
  if (r.code !== 0) {
    L(`Update failed (exit ${r.code}). Agate ${current} is still installed.`);
    return { updated: false, current, latest: latest.version };
  }
  L("Reload the extension (it is the same folder) and restart the bridge to use the new version.");
  return { updated: true, current, latest: latest.version };
}
