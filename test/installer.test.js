import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareVersions, install, uninstall, update } from "../src/install/installer.js";

// A small package to install from, so the test copies kilobytes, not the whole repo.
function fakePackage(root, version = "1.3.0") {
  const pkg = path.join(root, "pkg");
  mkdirSync(path.join(pkg, "src"), { recursive: true });
  mkdirSync(path.join(pkg, "extension"), { recursive: true });
  mkdirSync(path.join(pkg, "skill"), { recursive: true });
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@sanirudh17/agate", version, files: ["src/", "extension/", "skill/"] }));
  writeFileSync(path.join(pkg, "src", "cli.js"), "// cli\n");
  writeFileSync(path.join(pkg, "extension", "manifest.json"), "{}");
  writeFileSync(path.join(pkg, "skill", "SKILL.md"), "# agate skill\n");
  return pkg;
}

function setup({ agents = ["claude", "codex"], npmLatest = "" } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "agate-inst-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  mkdirSync(path.join(home, ".claude"), { recursive: true });
  mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
  writeFileSync(path.join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ mcp: { other: { type: "local", command: ["x"] } } }));
  mkdirSync(path.join(home, ".gemini"), { recursive: true });
  writeFileSync(path.join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { agate: { command: "my-own-agate" } } }));
  const calls = [];
  const registered = new Set();
  const run = (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd === "npm" && args[0] === "view") return npmLatest ? { code: 0, stdout: `${npmLatest}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "404" };
    if (cmd === "npx") return { code: 0, stdout: "", stderr: "" };
    if ((cmd === "claude" || cmd === "codex") && args[0] === "mcp") {
      if (args[1] === "get") return { code: registered.has(cmd) ? 0 : 1, stdout: "", stderr: "" };
      if (args[1] === "add") registered.add(cmd);
      if (args[1] === "remove") registered.delete(cmd);
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "" };
  };
  const lines = [];
  const overrides = { home, binDir: bin, platform: "win32", run, deferDelete: (f) => rmSync(f, { force: true }), has: (c) => agents.includes(c), log: (l) => lines.push(l), fromDir: fakePackage(root) };
  return { root, home, bin, calls, registered, overrides, lines, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("install: app in ~/.agate/app, marked shims, skills, MCP for found agents; the user's own entries are kept", () => {
  const s = setup();
  try {
    // An `agate` command that the installer did not make (npm link) must survive.
    mkdirSync(s.bin, { recursive: true });
    writeFileSync(path.join(s.bin, "agate.cmd"), "@echo npm link shim\r\n");
    const res = install(s.overrides);
    const app = path.join(s.home, ".agate", "app");
    assert.ok(existsSync(path.join(app, "src", "cli.js")));
    assert.ok(existsSync(path.join(app, "extension", "manifest.json")));
    assert.equal(readFileSync(path.join(s.bin, "agate.cmd"), "utf8"), "@echo npm link shim\r\n");
    assert.match(readFileSync(path.join(s.bin, "agate.ps1"), "utf8"), /agate-installer/);
    assert.ok(existsSync(path.join(s.home, ".agents", "skills", "agate", "SKILL.md")));
    assert.ok(existsSync(path.join(s.home, ".claude", "skills", "agate", "SKILL.md")));
    assert.ok(!existsSync(path.join(s.home, ".codex", "skills")), "no ~/.codex: no codex skill");
    assert.ok(s.calls.some((c) => c.startsWith("claude mcp add --scope user agate -- node ") && c.endsWith(" mcp")));
    assert.ok(s.calls.some((c) => c.startsWith("codex mcp add agate -- node ")));
    const oc = JSON.parse(readFileSync(path.join(s.home, ".config", "opencode", "opencode.json"), "utf8"));
    assert.deepEqual(oc.mcp.other, { type: "local", command: ["x"] });
    assert.equal(oc.mcp.agate.command[2], "mcp");
    const gem = JSON.parse(readFileSync(path.join(s.home, ".gemini", "settings.json"), "utf8"));
    assert.equal(gem.mcpServers.agate.command, "my-own-agate");
    assert.deepEqual(res.manifest.mcp.map((m) => m.agent).sort(), ["claude", "codex", "opencode"]);
    assert.ok(s.lines.some((l) => l.includes("Kept your existing")));
    assert.ok(s.lines.some((l) => l.includes(path.join(app, "extension"))));
  } finally {
    s.cleanup();
  }
});

test("install again (an update): replaces the app, keeps the record of what it added", () => {
  const s = setup();
  try {
    install(s.overrides);
    writeFileSync(path.join(s.overrides.fromDir, "src", "cli.js"), "// cli v2\n");
    const res = install(s.overrides);
    assert.equal(readFileSync(path.join(s.home, ".agate", "app", "src", "cli.js"), "utf8"), "// cli v2\n");
    assert.deepEqual(res.manifest.mcp.map((m) => m.agent).sort(), ["claude", "codex", "opencode"]);
    assert.equal(s.calls.filter((c) => c.startsWith("claude mcp add")).length, 1);
  } finally {
    s.cleanup();
  }
});

test("uninstall removes exactly what install added; notes stay unless --purge", () => {
  const s = setup();
  try {
    mkdirSync(s.bin, { recursive: true });
    writeFileSync(path.join(s.bin, "agate.cmd"), "@echo npm link shim\r\n");
    install(s.overrides);
    mkdirSync(path.join(s.home, ".agate", "notes"), { recursive: true });
    writeFileSync(path.join(s.home, ".agate", "notes", "site.md"), "note");
    uninstall(s.overrides);
    assert.ok(!existsSync(path.join(s.home, ".agate", "app")));
    assert.ok(existsSync(path.join(s.home, ".agate", "notes", "site.md")));
    assert.ok(existsSync(path.join(s.bin, "agate.cmd")), "the npm link shim is not ours");
    assert.ok(!existsSync(path.join(s.bin, "agate.ps1")));
    assert.ok(!existsSync(path.join(s.home, ".agents", "skills", "agate")));
    assert.equal(s.registered.size, 0);
    const oc = JSON.parse(readFileSync(path.join(s.home, ".config", "opencode", "opencode.json"), "utf8"));
    assert.equal(oc.mcp.agate, undefined);
    assert.ok(oc.mcp.other);
    const gem = JSON.parse(readFileSync(path.join(s.home, ".gemini", "settings.json"), "utf8"));
    assert.equal(gem.mcpServers.agate.command, "my-own-agate");
    install(s.overrides);
    uninstall(s.overrides, { purge: true });
    assert.ok(!existsSync(path.join(s.home, ".agate")));
  } finally {
    s.cleanup();
  }
});

test("update: newer on npm runs npx <pkg>@<v> install; same version is up to date; no npm falls back to GitHub", async () => {
  const s = setup({ npmLatest: "1.4.0" });
  try {
    install(s.overrides);
    let r = await update(s.overrides);
    assert.equal(r.updated, true);
    assert.ok(s.calls.includes("npx -y @sanirudh17/agate@1.4.0 install --source @sanirudh17/agate@1.4.0"));
    const s2 = setup({ npmLatest: "1.3.0" });
    install(s2.overrides);
    r = await update(s2.overrides);
    assert.equal(r.updated, false);
    s2.cleanup();
    const s3 = setup();
    install(s3.overrides);
    r = await update({ ...s3.overrides, fetch: async () => ({ json: async () => ({ version: "2.0.0" }) }) });
    assert.equal(r.updated, true);
    assert.ok(s3.calls.includes("npx -y github:sanirudh17/Agate install --source github:sanirudh17/Agate"));
    s3.cleanup();
  } finally {
    s.cleanup();
  }
});

test("compareVersions orders dotted versions numerically", () => {
  assert.equal(compareVersions("1.10.0", "1.9.3"), 1);
  assert.equal(compareVersions("1.3.0", "1.3.0"), 0);
  assert.equal(compareVersions("1.2.9", "1.3"), -1);
});

test("update prefers GitHub main when GitHub version is newer than npm, and CLI version flags match package.json", async () => {
  const s = setup({ npmLatest: "1.4.1" });
  try {
    install(s.overrides);
    const r = await update({ ...s.overrides, fetch: async () => ({ json: async () => ({ version: "1.5.0" }) }) });
    assert.equal(r.updated, true);
    assert.equal(r.latest, "1.5.0");
    assert.ok(s.calls.includes("npx -y github:sanirudh17/Agate install --source github:sanirudh17/Agate"));
  } finally {
    s.cleanup();
  }

  const pkgVer = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).version;
  const { execFileSync } = await import("node:child_process");
  for (const flag of ["version", "--version", "-v"]) {
    const out = execFileSync(process.execPath, [path.resolve("src/cli.js"), flag], { encoding: "utf8" }).trim();
    assert.ok(out.includes(`agate ${pkgVer}`), `Expected "${out}" to contain "agate ${pkgVer}" for "${flag}"`);
  }
});
