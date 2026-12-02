import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const EXT_DIR = path.resolve(import.meta.dirname, "../extension");
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

test("MV3 extension manifest.json is valid and all referenced files & PNG icons exist", () => {
  const manifestPath = path.join(EXT_DIR, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.side_panel?.default_path, "sidepanel.html");
  assert.equal(manifest.background?.service_worker, "background.js");
  assert.equal(manifest.background?.type, "module");
  assert.ok(manifest.permissions.includes("sidePanel"));
  assert.ok(manifest.permissions.includes("debugger"));

  const referenced = [
    manifest.side_panel.default_path,
    manifest.background.service_worker,
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
    ...(manifest.content_scripts || []).flatMap((cs) => cs.js || []),
  ];

  for (const rel of new Set(referenced)) {
    const abs = path.join(EXT_DIR, rel);
    assert.ok(fs.existsSync(abs), `Missing file referenced by manifest: ${rel}`);
    if (rel.endsWith(".png")) {
      const head = fs.readFileSync(abs).subarray(0, 8);
      assert.deepEqual(head, PNG_SIG, `Invalid PNG header in ${rel}`);
    }
  }
});

test("MV3 extension scripts pass Node syntax verification", () => {
  for (const file of ["background.js", "content.js", "sidepanel.js"]) {
    const abs = path.join(EXT_DIR, file);
    assert.doesNotThrow(() => {
      execFileSync(process.execPath, ["--check", abs], { stdio: "pipe" });
    }, `Syntax check failed for ${file}`);
  }
});

test("sidepanel.html is MV3 CSP-compliant (zero inline scripts or inline handlers)", () => {
  const html = fs.readFileSync(path.join(EXT_DIR, "sidepanel.html"), "utf8");
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, "Inline <script> violates MV3 CSP");
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "Inline event handler violates MV3 CSP");
  assert.match(html, /href="theme\.css"/);
  assert.match(html, /href="sidepanel\.css"/);
  assert.match(html, /src="sidepanel\.js"/);
});

test("theme.css exposes Zeron/Synara Obsidian & Paper tokens with self-hosted Geist fonts and zero-jank theme switch", () => {
  const css = fs.readFileSync(path.join(EXT_DIR, "theme.css"), "utf8");
  for (const token of ["--ua-canvas", "--ua-window", "--ua-surface", "--ua-border", "--ua-text", "--ua-accent", "--ua-font-sans", "--ua-font-mono"]) {
    assert.ok(css.includes(token), `Missing design token ${token}`);
  }
  assert.match(css, /font-family:\s*"Geist"/);
  assert.match(css, /font-family:\s*"Geist Mono"/);
  assert.match(css, /#9277b0/i);
  assert.match(css, /\[data-theme="light"\]/);
  assert.match(css, /ua-theme-switching/);
  assert.ok(fs.existsSync(path.join(EXT_DIR, "fonts", "geist-sans.woff2")));
  assert.ok(fs.existsSync(path.join(EXT_DIR, "fonts", "geist-mono.woff2")));
});

test("sidepanel.html is a single unified agent interface with revamped tabbed settings and zero raw select/details", () => {
  const html = fs.readFileSync(path.join(EXT_DIR, "sidepanel.html"), "utf8");
  assert.doesNotMatch(html, /adapter-tabs/);
  assert.doesNotMatch(html, /data-profile=/);
  assert.doesNotMatch(html, /<select\b/i, "Use custom segmented controls instead of cheap native <select>");
  assert.doesNotMatch(html, /<details\b/i, "Use custom toggle rows instead of native <details>");
  assert.match(html, /Ask anything/);
  assert.match(html, /What is on the screen\?/);
  assert.match(html, /id="historyTrigger"/);
  assert.match(html, /id="historyView"/);
  assert.match(html, /id="settingsTabs"/);
  assert.match(html, /settings-tabs-slider/);
  assert.match(html, /theme-preview-dark/);
  assert.match(html, /theme-preview-light/);
});

test("extension removes gemini-decision-1 key support and provides auto-detected multi-provider ACP, new tabs, Google Lens, and smoked-amethyst soft-glow overlay", () => {
  const contentJs = fs.readFileSync(path.join(EXT_DIR, "content.js"), "utf8");
  const bgJs = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");
  const html = fs.readFileSync(path.join(EXT_DIR, "sidepanel.html"), "utf8");
  const panelJs = fs.readFileSync(path.join(EXT_DIR, "sidepanel.js"), "utf8");
  const manifest = fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8");

  // Decision key completely removed from extension
  assert.doesNotMatch(bgJs, /gemini-decision-1|generativelanguage\.googleapis\.com/i);
  assert.doesNotMatch(html, /apiKeyInput|gemini-decision-1/i);
  assert.doesNotMatch(manifest, /generativelanguage\.googleapis\.com/i);

  // Redundant live-bar removed; composer morphs in-place with file upload & model picker
  assert.doesNotMatch(html, /class="live-bar"/);
  assert.match(html, /id="workingSurface"/);
  assert.match(html, /id="attachBtn"/);
  assert.match(html, /id="fileInput"/);
  assert.match(html, /id="modelPopover"/);

  // Expandable trace detail + new-tab tool + Google Lens workflow
  assert.match(panelJs, /trace-detail/);
  assert.match(panelJs, /ua-theme-switching/);
  assert.match(bgJs, /tool === "tabs\.open"/);
  assert.match(bgJs, /tool === "page\.googleLens"/);
  assert.match(bgJs, /chrome\.tabs\.create/);

  // Soft smoked-amethyst glow (zero yellow) + razor-sharp obsidian cursor + modern pill + screen-rect helper
  assert.doesNotMatch(contentJs, /217,\s*165,\s*110/);
  assert.match(contentJs, /#0b0b0f/);
  // Visuals only on the page in front of the user; one accent colour per agent; minimal pulsing mark.
  assert.match(contentJs, /function overlayInFront\(\)/);
  assert.match(contentJs, /document\.hasFocus\(\)/);
  assert.match(contentJs, /--ua-accent/);
  assert.match(contentJs, /canvas\.matrix/);
  assert.match(contentJs, /async function glideCursorToElement/);
  assert.match(contentJs, /\.target-ring/);
  assert.match(contentJs, /UA_COMPUTE_SCREEN_RECT/);
  assert.match(contentJs, /UA_READ_PAGE/);
  assert.match(contentJs, /UA_HIGHLIGHT/);
  assert.match(contentJs, /UA_CLEAR_HIGHLIGHTS/);

  // Blank/new-tab pages are a valid starting point, not a hard error
  assert.doesNotMatch(bgJs, /Switch to a normal webpage/);
  assert.match(bgJs, /function parseNavigationIntent/);
  assert.match(bgJs, /function restrictedObservation/);

  // Enabled GPT-6 series only (no retired GPT-5.x entries)
  assert.match(panelJs, /gpt-6\.2-sol/);
  assert.doesNotMatch(panelJs, /gpt-5\.\d/);
});
