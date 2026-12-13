#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseBatchInput } from "./core/batch-parser.js";
import { DEFAULT_ACP_BRIDGE_MODEL, DEFAULT_ACP_BRIDGE_PORT, DEFAULT_REAL_MODEL } from "./core/defaults.js";
import { callSessionDaemon } from "./daemon/session-daemon.js";
import { packageVersion } from "./install/installer.js";

// Heavy modules load only for the commands that use them: `agate os ...` and `agate ext ...` start
// without paying for the bridge, MCP server, demo server or brains.
const lazy = (path) => {
  let p;
  return () => (p ??= import(path));
};
const loadCdp = lazy("./browser/cdp-driver.js");
const loadBridge = lazy("./daemon/acp-bridge.js");
const loadMcp = lazy("./mcp/server.js");
const loadFactory = lazy("./factory.js");
const loadAdapters = lazy("./adapters/index.js");
const loadDemoServer = lazy("./demo/server.js");
const loadSmoke = lazy("./demo/smoke.js");
const loadDocExtract = lazy("./core/doc-extract.js");
const callExtensionRelay = async (...a) => (await loadMcp()).callExtensionRelay(...a);

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AGATE_VERSION = packageVersion(REPO_ROOT);
const SKILL_PATH = join(REPO_ROOT, "skill", "SKILL.md");

const HELP = `Agate v${AGATE_VERSION} — Local-First Browser & Windows Desktop Computer-Use Agent

Install, update, remove (npx @sanirudh17/agate install, or npx github:sanirudh17/Agate install):
  agate install [--force] [--no-skill] [--no-mcp] [--with-dexter]
                                         Copy Agate to ~/.agate/app, add the agate command, the skill and the MCP server to your agents
  agate update [--check] [--force]       Install the newest version (npm or GitHub, whichever is newer), refresh skills & reload extension
  agate uninstall [--purge]              Remove what install added (--purge: also notes and settings in ~/.agate)
  agate version | --version | -v         Show the version

Optional Local Visual-Motor Models (opt-in GPU add-ons; separate from your coding-agent planners):
  agate model list [--json]              List optional local models and their install status
  agate model add dexter [--dir <path>] [--cpu] [--skip-model]
                                         Install optional Dexter-1 0.8B visual-motor model (~9 GB download, ~2.6 GB VRAM)
  agate model status [dexter] [--json]   Show local visual-motor model readiness
  agate model test [dexter] [--json]     Verify Agate <-> Dexter MCP handshake and run drawn-screen GPU inference check
  agate model remove dexter              Remove the optional Dexter-1 0.8B installation (keeps core Agate untouched)
  agate dexter act "<instruction>"       Delegate a short pixel-level mouse/drag task to Dexter-1 0.8B
  agate atlas [list | clear [origin]]    Inspect or clear Agate's privacy-safe per-origin Site Atlas

MCP Server & Live Extension Relay (strictly browser-only; Chrome default + any Chromium browser):
  agate bridge [--port <n>] [--model <id>]
                                         Start persistent local ACP + Extension Relay bridge (127.0.0.1:49200)
  agate mcp [--bridge-url <url>]         Start strictly browser-only stdio MCP server (19 browser_* tools)
  agate read-doc <filePath>              Extract structured text & page count from local .pdf/.docx/.doc files
  agate ext tabs [--browser <name>]      List open tabs in Chrome (or specified Chromium browser)
  agate ext open <url> [--show]          Open a tab in Agate's background window (--show: in yours)
  agate ext switch <tabId>               Focus a tab by tabId
  agate ext close <tabId>                Close a tab by tabId
  agate ext nav <url> [--tab <id>]       Navigate active (or specified) tab
  agate ext snap [--tab <id>] [--json]   Compact @e1 DOM snapshot of your live browser tab
  agate ext read [--tab <id>]            Read full page text & headings
  agate ext upload [<@eN>] <filePath>    Attach a local file directly to <input type="file">
  agate ext click <@e1|x,y> [--tab <id>] Click element ref or viewport x,y on your live tab
  agate ext type <@e1> <text> [--submit] [--tab <id>]
  agate ext select <@e4> <value> [--tab <id>]
  agate ext press <key> [--tab <id>]     Press keyboard key (Enter, Escape, Tab, ArrowDown)
  agate ext scroll <dy> [--dx <n>] [--tab <id>]
  agate ext shot [--out <file>] [--tab <id>]

Autonomous Agent Mode:
  node src/cli.js demo [options]         Run the agent against the local signup form
  node src/cli.js run --url <u> --task <t>  Run a natural-language task on any URL
  node src/cli.js ask --url <u>          Ask a question about a page (screenshot + snapshot)
  node src/cli.js smoke [--headed]       Run the real-Chrome smoke suite across all 4 adapters
  node src/cli.js adapters               List product adapters, control paths, and evidence status
  node src/cli.js serve [--port <n>]     Serve only the local demo form page

Direct Persistent Session Mode (agent-browser / agent-desktop workflow):
  node src/cli.js open <url>             Open URL in a warm persistent session daemon
  node src/cli.js snapshot [-i] [--json] Print compact @e1 interactive snapshot tree
  node src/cli.js click <@e1|x,y>        Click an element ref or viewport coordinate
  node src/cli.js fill <@e1> <text>      Clear and enter text into an element ref (--submit for Enter)
  node src/cli.js select <@e4> <value>   Select a <select> option by value or visible label
  node src/cli.js press <key>            Press key or chord (Enter, Tab, Ctrl+L, ArrowDown)
  node src/cli.js scroll <dy> [--dx <n>] Scroll viewport via real mouseWheel / DOM scroll
  node src/cli.js get <url|title|text>   Read current page URL, title, or visible text
  node src/cli.js screenshot [--out <f>] Capture viewport screenshot
  node src/cli.js visual-act "<instr>"   Run optional Dexter-1 0.8B pixel click/drag inside the browser tab
  node src/cli.js tabs [list|open <u>|activate <id>|close <id>]
  node src/cli.js close                  Close the persistent session browser and daemon

Desktop OS Computer-Use Mode (Windows UI Automation + SendInput, requires --allow-os-input):
  node src/cli.js os windows --allow-os-input
  node src/cli.js os snapshot [--app <title>] [--json] --allow-os-input
  node src/cli.js os click <@d1|x,y> --allow-os-input
  node src/cli.js os fill <@d1> <text> --allow-os-input
  node src/cli.js os type <text> --allow-os-input
  node src/cli.js os key <chord> --allow-os-input
  node src/cli.js os focus <title> --allow-os-input
  node src/cli.js os clipboard [get|set <text>|clear] --allow-os-input
  node src/cli.js os screenshot [--out <f>] --allow-os-input
  node src/cli.js os visual "<instr>" [--app <title>] --allow-os-input   Dexter-1 pixel click/drag on desktop/Electron apps
  node src/cli.js os stop [--clear] --allow-os-input   Stop every desktop agent (also Ctrl+Alt+Esc / the pill)

Skill:
  node src/cli.js skill                  Print the bundled SKILL.md guide for AI coding agents

Common Options:
  --product <id>         agate (default) | aside | comet | dia | universal
  --session <name>       Persistent session name (default: default)
  --brain <kind>         acp (default) | anthropic | gemini | decision (add-on) | mock
  --addon <name>         Optional add-on: decision (System-1 gemini-decision-1 front-end + core System-2 fallback)
  --model <id>           Model id (default for acp: ${DEFAULT_REAL_MODEL}; fast free: opencode/flint-40b-free)
  --no-batch             Disable batched actions (1 action per step)
  --vision               Attach viewport JPEG screenshot on every decide() step
  --headed               Show browser window (default: headless)
  --chrome <path>        Explicit Chrome/Edge executable
  --attach <port>        Attach to running Chrome DevTools port
  --max-steps <n>        Step limit (default: 20)
  --pause-at <n>         Pause after action n, then resume
  --pause-ms <n>         Pause duration in ms (default: 1000)
  --stop-at <n>          Stop after action n to verify unwind
  --allow-os-input       Enable desktop OS computer-use tools (os.*)
  --block-input          Force trusted-input blocking on/off in the overlay
  --acp-allow-tools      Allow ACP subprocess tools (default: denied)
  --json                 Machine-readable JSON output for session commands
  -h, --help             Show this help
`;

const BOOLEAN_FLAGS = new Set([
  "force",
  "purge",
  "check",
  "no-skill",
  "no-mcp",
  "snap",
  "snapshot",
  "allow-os-input",
  "full",
  "disable-diffing",
  "json",
  "read",
  "headed",
  "incognito",
  "vision",
  "no-batch",
  "no-bail",
  "no-launch",
  "keep-open",
  "submit",
  "bg",
  "append",
  "help",
  "version",
  "acp-allow-tools",
  "block-input",
  "close",
]);

export function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === "-i") {
      args.i = true;
      continue;
    }
    if (token === "-h") {
      args.h = true;
      continue;
    }
    if (token === "-v" || token === "-V") {
      args.v = true;
      continue;
    }
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }
    const [key, inline] = token.slice(2).split("=");
    if (inline !== undefined) {
      args[key] = inline;
    } else if (BOOLEAN_FLAGS.has(key)) {
      args[key] = true;
    } else if (argv[index + 1] && !argv[index + 1].startsWith("--") && argv[index + 1] !== "-i") {
      args[key] = argv[++index];
    } else {
      args[key] = true;
    }
  }
  return args;
}

async function connectBrowser(args) {
  if (args.attach) {
    const driver = await (await loadCdp()).CdpDriver.connect(Number(args.attach));
    return { driver, chrome: null, mode: `attached port ${args.attach}`, launchMs: 0 };
  }
  const chromePath = (await loadCdp()).resolveChromePath(args.chrome);
  if (!chromePath) {
    throw new Error("No Chrome/Edge found. Pass --chrome <path>, set CHROME_PATH, or use --attach <port>.");
  }
  const t0 = performance.now();
  const chrome = await (await loadCdp()).launchChrome({
    chromePath,
    headless: !args.headed,
    incognito: Boolean(args.incognito),
  });
  const driver = await (await loadCdp()).CdpDriver.connect(chrome.wsUrl);
  return {
    driver,
    chrome,
    mode: `${chromePath} (${args.headed ? "headed" : "headless"})`,
    launchMs: Math.round((performance.now() - t0) * 10) / 10,
  };
}

function printEvent(event) {
  switch (event.type) {
    case "observation":
      console.log(
        `\n[step ${event.step}] observe=${event.observeMs}ms | "${event.perception.title || "(untitled)"}" — ${event.perception.elements?.length ?? 0} elements`,
      );
      break;
    case "decision":
      console.log(
        `  decide=${event.decideMs}ms${event.decision?.thought ? ` · ${event.decision.thought}` : ""}`,
      );
      break;
    case "action": {
      const ok = event.result?.ok === false ? "✗" : "✓";
      const args = JSON.stringify(event.action?.args ?? {});
      const clipped = args.length > 160 ? `${args.slice(0, 160)}…` : args;
      console.log(`  → [${event.actionMs}ms] ${event.action.tool} ${clipped} ${ok}`);
      if (event.result?.error) console.log(`    error: ${event.result.error}`);
      break;
    }
    case "step-timing":
      console.log(
        `  ⏱ step ${event.step}: observe=${event.observeMs}ms decide=${event.decideMs}ms act=${event.actMs}ms total=${event.totalMs}ms (${event.actionsCount} actions)`,
      );
      break;
    case "tool-error":
      console.log(`  ! tool-error: ${event.error}`);
      break;
    case "done":
      console.log(`\nDone: ${event.summary}`);
      break;
    case "stopped":
      console.log(`\nStopped: ${event.reason}`);
      break;
    case "error":
      console.log(`\nError: ${event.error}`);
      break;
    case "limit":
      console.log(`\nStep limit reached (${event.step}).`);
      break;
    default:
      break;
  }
}

function scriptedSignals(session, args) {
  const pauseAt = Number(args["pause-at"] ?? 0) || null;
  const stopAt = Number(args["stop-at"] ?? 0) || null;
  if (!pauseAt && !stopAt) return () => {};

  let actionCount = 0;
  return (event) => {
    if (event.type !== "action") return;
    actionCount += 1;
    if (pauseAt && actionCount === pauseAt) {
      session.pause();
      console.log('\n  ⏸  --pause-at triggered ("Paused — the page is yours")');
      setTimeout(() => {
        console.log("  ▶  resuming");
        session.resume();
      }, Number(args["pause-ms"] ?? 1000));
    }
    if (stopAt && actionCount === stopAt) {
      console.log("\n  ■  --stop-at triggered (unwinding)");
      session.stop("stopped by --stop-at");
    }
  };
}

async function saveShot(adapter, outDir, prefix) {
  await mkdir(outDir, { recursive: true });
  const shot = await adapter.screenshot({ format: "png" });
  const ext = shot.format === "jpeg" ? "jpg" : "png";
  const file = join(outDir, `${prefix}-${new Date().toISOString().replace(/[:.]/g, "-")}.${ext}`);
  await writeFile(file, Buffer.from(shot.data, "base64"));
  return file;
}

async function executeRun(args, { url, task, server = null }) {
  const product = args.product ?? "agate";
  const brainKind = args.brain ?? "acp";
  const batch = !args["no-batch"];
  const maxSteps = Number(args["max-steps"] ?? 20);
  const outDir = resolve(args.out ?? "out");

  const { driver, chrome, mode, launchMs } = await connectBrowser(args);
  const agent = (await loadFactory()).createAgent({
    product,
    brain: brainKind,
    addon: args.addon ?? null,
    model: args.model,
    driver,
    maxSteps,
    batch,
    vision: Boolean(args.vision),
    allowOsInput: Boolean(args["allow-os-input"]),
    blockInput: typeof args["block-input"] === "boolean" ? args["block-input"] : undefined,
    allowAcpTools: Boolean(args["acp-allow-tools"]),
  });

  console.log("Universal Computer-Use Agent");
  console.log(`  product:  ${agent.product.id} [${agent.product.status}] — ${agent.product.name}`);
  console.log(`  control:  ${agent.product.controlPath}`);
  console.log(`  takeover: ${agent.product.takeoverStyle}`);
  console.log(
    `  brain:    ${agent.brain.name}${agent.brain.model ? ` (${agent.brain.model})` : ""} | batch=${batch} vision=${Boolean(args.vision)}`,
  );
  console.log(`  chrome:   ${mode} (launch+connect=${launchMs}ms)`);
  console.log(`  page:     ${url}`);
  console.log(`  task:     ${task}`);

  try {
    const tWarm = performance.now();
    await Promise.all([driver.open(url), agent.brain.start?.() ?? Promise.resolve()]);
    const warmMs = Math.round((performance.now() - tWarm) * 10) / 10;
    console.log(`  warmup:   ${warmMs}ms (open + brain start in parallel)`);

    const signal = scriptedSignals(agent.session, args);
    const result = await agent.run(task, {
      onEvent: (event) => {
        printEvent(event);
        signal(event);
      },
    });

    let shotFile = null;
    if (args["save-screenshot"]) {
      shotFile = await saveShot(agent.adapter, outDir, agent.product.id).catch(() => null);
    }

    console.log("\n────────────────────────────────────────");
    console.log(result.ok ? `RESULT: ${result.summary}` : `RESULT: ${result.reason}`);
    console.log(
      `Timing: steps=${result.steps} observe=${result.timing.observeMs}ms decide=${result.timing.decideMs}ms act=${result.timing.actMs}ms total=${result.timing.totalMs}ms`,
    );
    if (shotFile) console.log(`Screenshot: ${shotFile}`);
    return result.ok ? 0 : 1;
  } finally {
    await agent.close({ closeDriver: true }).catch(() => {});
    await chrome?.close().catch(() => {});
    await server?.close().catch(() => {});
  }
}

async function commandAsk(args) {
  if (!args.url) throw new Error('The "ask" command requires --url <url>');
  const question = args.question ?? "What is on this page?";
  const { driver, chrome } = await connectBrowser(args);
  const agent = (await loadFactory()).createAgent({
    product: args.product ?? "agate",
    brain: args.brain ?? "acp",
    model: args.model,
    driver,
  });

  try {
    await Promise.all([driver.open(args.url), agent.brain.start?.() ?? Promise.resolve()]);
    const { answer, context } = await agent.ask(question, {
      includeScreenshot: !args["no-screenshot"],
    });
    console.log(`\nAnswer (${agent.product.id} [${agent.product.status}]):\n\n${answer}`);
    console.log(
      `\nContext: ${context.title} — ${context.url} (${context.elementCount} elements, ${context.textLength} chars, screenshot=${context.hasScreenshot ? `${context.screenshotBytes}B` : "no"})`,
    );
    return 0;
  } finally {
    await agent.close({ closeDriver: true }).catch(() => {});
    await chrome?.close().catch(() => {});
  }
}

async function commandDaemon(command, args) {
  const session = args.session ?? "default";
  const product = args.product ?? "agate";
  const common = {
    session,
    product,
    headed: Boolean(args.headed),
    incognito: Boolean(args.incognito),
    chromePath: args.chrome,
    cdpUrl: args["cdp-url"] ?? (args.attach ? String(args.attach) : null),
    allowOsInput: Boolean(args["allow-os-input"]),
  };

  let res;
  if (command === "open") {
    const url = args._[1] ?? args.url;
    if (!url) throw new Error('Usage: node src/cli.js open <url> [--read]');
    res = await callSessionDaemon({
      ...common,
      command: "open",
      payload: { url, overlay: !args["no-overlay"], read: Boolean(args.read) },
      autoStart: true,
    });
    if (args.read && !args.json && res.text) {
      console.log(`URL: ${res.url}\nTitle: ${res.title}\n\n${res.text}`);
      return 0;
    }
  } else if (command === "snapshot") {
    res = await callSessionDaemon({
      ...common,
      command: "snapshot",
      payload: {
        interactiveOnly: Boolean(args.i || args.interactive),
        includeText: !args["no-text"],
        full: Boolean(args.full),
        diff: !args["no-diff"],
      },
      autoStart: false,
    });
    if (!args.json) {
      console.log(res.text);
      return 0;
    }
  } else if (command === "form") {
    res = await callSessionDaemon({ ...common, command: "form", payload: {}, autoStart: false });
    if (!args.json && res.text) {
      console.log(res.text);
      return 0;
    }
  } else if (command === "read") {
    const selector = args.s ?? args.selector ?? args._[1] ?? "";
    res = await callSessionDaemon({
      ...common,
      command: "read",
      payload: { selector, nav: Boolean(args.nav) },
      autoStart: false,
    });
    if (!args.json && res.text !== undefined) {
      console.log(res.text);
      return 0;
    }
  } else if (command === "query") {
    const selector = args._[1] ?? args.selector ?? args.s;
    if (!selector) throw new Error('Usage: node src/cli.js query <css-selector> [--fields name=h2,url=a@href]');
    res = await callSessionDaemon({
      ...common,
      command: "query",
      payload: { selector, fields: args.fields ?? "" },
      autoStart: false,
    });
  } else if (command === "links") {
    res = await callSessionDaemon({
      ...common,
      command: "links",
      payload: { pattern: args._[1] ?? args.pattern ?? "" },
      autoStart: false,
    });
    if (!args.json && Array.isArray(res.links)) {
      for (const l of res.links) console.log(`${l.text || "(link)"} -> ${l.href}`);
      return 0;
    }
  } else if (command === "find") {
    const kind = args._[1];
    const query = args._[2];
    const action = args._[3] ?? "click";
    const value = args._[4] ?? args.value ?? "";
    if (!kind || !query) {
      throw new Error('Usage: node src/cli.js find <label|role|text> <query> <click|fill|select|hover|press> [value] [--name <name>]');
    }
    res = await callSessionDaemon({
      ...common,
      command: "find",
      payload: { kind, query, action, value, name: args.name ?? "", submit: Boolean(args.submit) },
      autoStart: false,
    });
  } else if (command === "notes") {
    const sub = args._[1] ?? "get";
    const text = args._.slice(2).join(" ");
    res = await callSessionDaemon({
      ...common,
      command: "notes",
      payload: { sub, text, url: args.site ?? args.url ?? "" },
      autoStart: true,
    });
    if (!args.json && sub === "get" && typeof res.text === "string") {
      console.log(res.text || `(no notes for ${res.host})`);
      return 0;
    }
  } else if (command === "click") {
    const target = args._[1];
    if (!target) throw new Error('Usage: node src/cli.js click <@e1|x,y>');
    res = await callSessionDaemon({ ...common, command: "click", payload: { target }, autoStart: false });
  } else if (command === "hover") {
    const target = args._[1];
    if (!target) throw new Error('Usage: node src/cli.js hover <@e1|x,y>');
    res = await callSessionDaemon({ ...common, command: "hover", payload: { target }, autoStart: false });
  } else if (command === "fill") {
    const elementId = args._[1];
    const text = args._[2] ?? args.text;
    if (!elementId || text === undefined) {
      throw new Error('Usage: node src/cli.js fill <e1|@e1> <text> (in PowerShell use e1 or quote "@e1")');
    }
    res = await callSessionDaemon({
      ...common,
      command: "fill",
      payload: { elementId, text, clear: !args.append, submit: Boolean(args.submit) },
      autoStart: false,
    });
  } else if (command === "select") {
    const elementId = args._[1];
    const value = args._[2];
    if (!elementId || !value) throw new Error('Usage: node src/cli.js select <@e4> <value>');
    res = await callSessionDaemon({ ...common, command: "select", payload: { elementId, value }, autoStart: false });
  } else if (command === "upload") {
    const first = args._[1];
    const second = args._[2];
    const filePath = second ? second : first;
    const elementId = second ? first : (args.target || args.ref || "");
    if (!filePath) throw new Error('Usage: node src/cli.js upload [<@eN|label>] <filePath>');
    res = await callSessionDaemon({ ...common, command: "upload", payload: { elementId, filePath }, autoStart: false });
  } else if (command === "press") {
    const key = args._[1];
    if (!key) throw new Error('Usage: node src/cli.js press <key>');
    res = await callSessionDaemon({ ...common, command: "press", payload: { key }, autoStart: false });
  } else if (command === "scroll") {
    const dy = Number(args._[1] ?? args.dy ?? 600);
    const dx = Number(args.dx ?? 0);
    res = await callSessionDaemon({ ...common, command: "scroll", payload: { dx, dy }, autoStart: false });
  } else if (command === "get") {
    const what = args._[1] ?? "text";
    res = await callSessionDaemon({ ...common, command: "get", payload: { what }, autoStart: false });
    if (!args.json) {
      console.log(res[what] ?? res.text ?? "");
      return 0;
    }
  } else if (command === "wait-change") {
    res = await callSessionDaemon({
      ...common,
      command: "wait-change",
      payload: {
        timeoutMs: Number(args.timeout ?? args._[1] ?? 8000),
        settleMs: Number(args.settle ?? 450),
      },
      autoStart: false,
    });
  } else if (command === "screenshot") {
    const outPath = args.out ?? args._[1];
    const fmt = args.format ?? (outPath && /\.png$/i.test(outPath) ? "png" : "jpeg");
    res = await callSessionDaemon({
      ...common,
      command: "screenshot",
      payload: { path: outPath, format: fmt },
      autoStart: false,
    });
  } else if (command === "batch") {
    let raw = args._[1];
    if (args.file) {
      raw = await readFile(resolve(args.file), "utf8");
    } else if (raw === "-" || (!raw && !process.stdin.isTTY)) {
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      raw = Buffer.concat(chunks).toString("utf8").trim();
    }
    if (!raw) throw new Error('Usage: agate batch - (accepts JSON arrays OR line-oriented commands like "click @e1\\nfill @e2 \\"Ada\\"")');
    const steps = parseBatchInput(raw);
    res = await callSessionDaemon({
      ...common,
      command: "batch",
      payload: { steps, bail: args["no-bail"] ? false : true },
      autoStart: true,
    });
  } else if (command === "tabs") {
    const sub = args._[1] ?? "list";
    res = await callSessionDaemon({
      ...common,
      command: "tabs",
      payload: { sub, url: args._[2], targetId: args._[2] },
      autoStart: false,
    });
  } else if (command === "visual-act") {
    const instruction = args._.slice(1).join(" ").trim() || String(args.instruction || "").trim();
    if (!instruction) throw new Error('Usage: agate visual-act "<short mouse/drag instruction>"');
    res = await callSessionDaemon({ ...common, command: "visual-act", payload: { instruction } });
  } else if (command === "close") {
    res = await callSessionDaemon({ ...common, command: "close", payload: {}, autoStart: false });
  } else if (command === "os") {
    const sub = args._[1];
    if (!sub) throw new Error("Usage: node src/cli.js os <windows|snapshot|click|fill|type|key|focus|clipboard|screenshot> ...");
    const wantSnap = Boolean(args.snap || args.snapshot || (sub !== "snapshot" && sub !== "wait" && sub !== "omnibox" && args.query));
    const payload = {
      sub,
      allowOsInput: Boolean(args["allow-os-input"]),
      delivery: args.foreground ? "foreground" : args["background-only"] || args.background ? "background" : "auto",
      ...(wantSnap
        ? {
            afterSnapshot: {
              app: args.app ?? args.title ?? "",
              query: args.query ?? "",
              disableDiffing: Boolean(args["disable-diffing"] || args.full || args.query),
              maxDepth: Number(args["max-depth"] ?? 5),
              maxNodes: Number(args["max-nodes"] ?? 120),
            },
          }
        : {}),
    };
    if (sub === "clipboard") {
      payload.action = String(args._[2] || "get").toLowerCase();
      payload.text = args._[3] ?? args.text ?? "";
    } else if (sub === "snapshot") {
      payload.args = {
        app: args.app ?? args._[2] ?? "",
        query: args.query ?? "",
        rootRef: args.ref ?? args["element-ref"] ?? "",
        disableDiffing: Boolean(args["disable-diffing"] || args.full),
        maxDepth: Number(args["max-depth"] ?? 5),
        maxNodes: Number(args["max-nodes"] ?? 120),
      };
    } else if (sub === "wait") {
      payload.args = {
        app: args.app ?? "",
        text: args.text ?? "",
        enabled: args.enabled ?? "",
        windowTitle: args["window-title"] ?? "",
        timeoutMs: Number(args.timeout ?? 10000),
      };
    } else if (sub === "click") {
      const targets = args._.slice(2).filter((t) => String(t).trim() !== "");
      if (targets.length > 1) {
        payload.sub = "batch";
        payload.steps = [...(args.app ? [["app", args.app]] : []), ...targets.map((r) => ["click", r])];
      } else {
        payload.target = args._[2];
        payload.button = args.button ?? "left";
        if (args.app) payload.app = args.app;
      }
    } else if (sub === "hover") {
      payload.target = args._[2];
    } else if (sub === "drag") {
      payload.x1 = args._[2];
      payload.y1 = args._[3];
      payload.x2 = args._[4];
      payload.y2 = args._[5];
      payload.steps = args.steps;
    } else if (sub === "lens" || sub === "google-lens" || sub === "googleLens") {
      payload.sub = "googleLens";
      payload.x1 = args._[2] ?? args.x1;
      payload.y1 = args._[3] ?? args.y1;
      payload.x2 = args._[4] ?? args.x2;
      payload.y2 = args._[5] ?? args.y2;
      payload.app = args.app ?? "";
      payload.closePanel = !args["keep-open"];
      if (args.timeout) payload.timeoutMs = Number(args.timeout);
      if (args.screenshot) payload.screenshotPath = args.screenshot;
    } else if (sub === "stop") {
      payload.sub = "stop";
      if (args.clear) payload.clear = true;
    } else if (sub === "scroll-to" || sub === "scrollTo") {
      payload.sub = "scroll-to";
      payload.target = args._.slice(2).join(" ");
      if (args.app) payload.app = args.app;
    } else if (sub === "scroll") {
      payload.dy = args._[2] ?? args.dy ?? 300;
      payload.x = args.x ?? 640;
      payload.y = args.y ?? 450;
    } else if (sub === "fill") {
      payload.ref = args._[2];
      payload.text = args._[3];
      if (args.app) payload.app = args.app;
    } else if (sub === "type") {
      payload.text = args._[2];
    } else if (sub === "paste") {
      payload.text = args._[2];
    } else if (sub === "key") {
      payload.key = args._[2];
    } else if (sub === "focus") {
      payload.title = args._[2];
      payload.launchIfMissing = !args["no-launch"];
    } else if (sub === "launch") {
      payload.app = args._[2] ?? args.app;
      payload.title = args.title;
    } else if (sub === "omnibox") {
      payload.query = args._[2] ?? args.query;
      payload.app = args.app ?? "Chrome";
      payload.match = args.match;
    } else if (sub === "scroll-collect" || sub === "scrollCollect") {
      payload.sub = "scroll-collect";
      payload.args = {
        app: args.app ?? args._[2] ?? "",
        ...(args["max-scrolls"] ? { maxScrolls: Number(args["max-scrolls"]) } : {}),
        dy: Number(args.dy ?? 700),
        ...(args.x ? { x: Number(args.x) } : {}),
        ...(args.y ? { y: Number(args.y) } : {}),
      };
    } else if (sub === "overlay") {
      payload.action = args._[2] ?? "show";
      payload.label = args._[3] ?? args.label ?? "Agent is taking over";
    } else if (sub === "batch") {
      let raw = args._[2];
      if (args.file) {
        raw = await readFile(resolve(args.file), "utf8");
      } else if (raw === "-" || (!raw && !process.stdin.isTTY)) {
        const chunks = [];
        for await (const c of process.stdin) chunks.push(c);
        raw = Buffer.concat(chunks).toString("utf8").trim();
      }
      if (!raw) throw new Error('Usage: node src/cli.js os batch - --allow-os-input (JSON arrays or line-oriented commands)');
      payload.steps = parseBatchInput(raw);
    } else if (sub === "minimize" || sub === "restore") {
      payload.title = args._[2];
    } else if (sub === "frame") {
      payload.title = args._[2];
      payload.x = args._[3];
      payload.y = args._[4];
      payload.width = args._[5];
      payload.height = args._[6];
    } else if (sub === "screenshot") {
      payload.app = args.app;
      payload.path = args.out ?? args._[2];
    } else if (sub === "visual" || sub === "visual-act" || sub === "visualAct") {
      payload.sub = "visual";
      payload.instruction = args._.slice(2).join(" ").trim() || String(args.instruction || "").trim();
      if (args.app) payload.app = args.app;
      if (args.mode) payload.mode = args.mode;
    }
    res = await callSessionDaemon({ ...common, command: "os", payload, autoStart: true });
    if (args.close) {
      try {
        await callSessionDaemon({ ...common, command: "close", payload: {}, autoStart: false });
      } catch {
        /* ignore if already closed */
      }
    }
    if ((sub === "snapshot" || wantSnap) && !args.json && res.text) {
      const summary = summarizeOsAction(res);
      if (summary) console.log(summary);
      console.log(res.text);
      if (args.close) console.log(`[Session "${session}" closed]`);
      return res.ok === false ? 1 : 0;
    }
    if (res?.ok === false) {
      console.log(JSON.stringify(res, null, 2));
      return 1;
    }
  }

  console.log(JSON.stringify(res, null, 2));
  return 0;
}

/** One line that tells the agent what the action actually did, so a readback never hides a failure. */
export function summarizeOsAction(res) {
  if (!res || typeof res !== "object") return "";
  const steps = Array.isArray(res.results) ? res.results : res.mode || res.code ? [res] : [];
  if (!steps.length) return "";
  const okCount = steps.filter((r) => r && r.ok !== false).length;
  const modes = [...new Set(steps.filter((r) => r?.ok !== false && r?.mode).map((r) => r.mode))].join(",");
  const total = res.total ?? steps.length;
  const extras = [res.foregroundRestored ? "foreground handed back" : "", steps.some((r) => r?.restored) ? "restored minimized window" : ""]
    .filter(Boolean)
    .join("; ");
  if (res.ok === false) {
    const bad = steps.find((r) => r?.ok === false) ?? res;
    const at = res.failedStep ? `step ${res.failedStep}/${total}` : "action";
    return `Action FAILED at ${at}: ${bad.error || bad.code || "unknown error"}`;
  }
  return `Action ok: ${okCount}/${total}${modes ? ` (${modes})` : ""}${extras ? ` | ${extras}` : ""}`;
}

const COMMAND_ALIASES = {
  goto: "open",
  navigate: "open",
  visit: "open",
  snap: "snapshot",
  key: "press",
  shot: "screenshot",
  quit: "close",
  exit: "close",
};

const DAEMON_COMMANDS = new Set([
  "open",
  "snapshot",
  "form",
  "read",
  "query",
  "links",
  "find",
  "notes",
  "click",
  "hover",
  "fill",
  "select",
  "upload",
  "press",
  "scroll",
  "get",
  "wait-change",
  "screenshot",
  "visual-act",
  "batch",
  "tabs",
  "os",
  "close",
]);

async function commandExt(args) {
  const bridgeUrl = args["bridge-url"] || `http://127.0.0.1:${args.port ?? DEFAULT_ACP_BRIDGE_PORT}`;
  const sub = String(args._[1] || "tabs").toLowerCase();
  const tabId = args.tab ? Number(args.tab) : undefined;
  // No --browser: use whichever browser has the extension (the one that last connected), like MCP.
  const opts = { bridgeUrl, browser: args.browser || "chrome", browserExplicit: Boolean(args.browser) };

  const stripAt = (v) => String(v ?? "").trim().replace(/^@/, "");
  let res;
  if (sub === "tabs" || sub === "list") {
    res = await callExtensionRelay("tabs.list", {}, opts);
    if (!args.json && Array.isArray(res.tabs)) {
      for (const t of res.tabs) {
        console.log(`${t.active ? "*" : " "} [${t.tabId}] ${t.title || "(untitled)"} — ${t.url}`);
      }
      return 0;
    }
  } else if (sub === "open") {
    res = await callExtensionRelay("tabs.open", { url: args._[2], show: Boolean(args.show) }, opts);
  } else if (sub === "switch" || sub === "activate") {
    res = await callExtensionRelay("tabs.switch", { tabId: Number(args._[2]) }, opts);
  } else if (sub === "close") {
    res = await callExtensionRelay("tabs.close", { tabId: Number(args._[2]) }, opts);
  } else if (sub === "nav" || sub === "navigate" || sub === "goto") {
    res = await callExtensionRelay("page.navigate", { url: args._[2], tabId }, opts);
  } else if (sub === "snap" || sub === "snapshot" || sub === "observe") {
    res = await callExtensionRelay("page.observe", { tabId }, opts);
    if (!args.json && res?.observation) {
      const obs = res.observation;
      console.log(`Tab #${res.tabId}: ${obs.title || "(untitled)"} — ${obs.url || ""}`);
      for (const el of (obs.elements || []).slice(0, 120)) {
        const label = String(el.label || el.text || el.placeholder || el.name || "").replace(/\s+/g, " ").trim().slice(0, 90);
        console.log(`  @${el.id} [${el.role || el.tag}] ${label}${el.value ? ` value=${JSON.stringify(el.value)}` : ""}`);
      }
      return 0;
    }
  } else if (sub === "read") {
    res = await callExtensionRelay("page.read", { tabId }, opts);
    if (!args.json && res?.page) {
      console.log(`${res.page.title}\n${res.page.url}\n\n${res.page.text || ""}`);
      return 0;
    }
  } else if (sub === "click") {
    const target = String(args._[2] || "");
    if (/^\d+\s*,\s*\d+$/.test(target)) {
      const [x, y] = target.split(",").map((n) => Number(n.trim()));
      res = await callExtensionRelay("page.clickAt", { x, y, tabId }, opts);
    } else if (/^@?e\d+$/i.test(target)) {
      res = await callExtensionRelay("page.click", { elementId: stripAt(target), tabId }, opts);
    } else {
      res = await callExtensionRelay("page.click", { target, tabId }, opts);
    }
  } else if (sub === "type" || sub === "fill") {
    const t = String(args._[2] || "");
    const payload = /^@?e\d+$/i.test(t) ? { elementId: stripAt(t) } : { target: t };
    res = await callExtensionRelay(
      "page.type",
      { ...payload, text: args._[3] ?? "", clear: args.clear !== "false", submit: Boolean(args.submit), tabId },
      opts,
    );
  } else if (sub === "select") {
    const t = String(args._[2] || "");
    const payload = /^@?e\d+$/i.test(t) ? { elementId: stripAt(t) } : { target: t };
    res = await callExtensionRelay("page.select", { ...payload, value: args._[3] ?? "", tabId }, opts);
  } else if (sub === "upload") {
    const first = String(args._[2] || "");
    const second = String(args._[3] || "");
    const rawFile = second || first;
    const rawTarget = second ? first : String(args.target || args.ref || "");
    if (!rawFile) throw new Error("Usage: agate ext upload [<@eN|label>] <filePath> [--tab <id>]");
    const absPath = resolve(rawFile);
    const buf = await readFile(absPath);
    const targetPayload = rawTarget
      ? /^@?e\d+$/i.test(rawTarget)
        ? { elementId: stripAt(rawTarget) }
        : { target: rawTarget }
      : {};
    res = await callExtensionRelay(
      "page.upload",
      {
        ...targetPayload,
        fileName: basename(absPath),
        mimeType: (await loadMcp()).inferMimeType(absPath),
        base64: buf.toString("base64"),
        append: Boolean(args.append),
        tabId,
      },
      opts,
    );
  } else if (sub === "wait") {
    res = await callExtensionRelay(
      "page.wait",
      {
        text: args.text || "",
        selector: args.selector || "",
        urlContains: args["url-contains"] || "",
        quietMs: Number(args.settle || 250),
        timeoutMs: Number(args.timeout || 8000),
        tabId,
      },
      { ...opts, timeoutMs: Math.max(12000, Number(args.timeout || 8000) + 4000) },
    );
  } else if (sub === "batch") {
    let raw = args._[2];
    if (args.file) {
      raw = await readFile(resolve(args.file), "utf8");
    } else if (raw === "-" || (!raw && !process.stdin.isTTY)) {
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      raw = Buffer.concat(chunks).toString("utf8").trim();
    }
    if (!raw) throw new Error("Usage: agate ext batch - (JSON array or line-oriented commands)");
    const parsed = parseBatchInput(raw);
    const steps = parsed.map((s) => {
      if (s.tool) return s;
      const op = String(s.op || s.command || "").toLowerCase();
      if (op === "click") return { tool: "page.click", args: /^@?e\d+$/i.test(s.ref || s.target || "") ? { elementId: stripAt(s.ref || s.target) } : { target: s.target || s.ref } };
      if (op === "fill" || op === "type") return { tool: "page.type", args: { ...(/^@?e\d+$/i.test(s.ref || s.target || "") ? { elementId: stripAt(s.ref || s.target) } : { target: s.target || s.ref }), text: s.text ?? "", submit: Boolean(s.submit) } };
      if (op === "select") return { tool: "page.select", args: { ...(/^@?e\d+$/i.test(s.ref || s.target || "") ? { elementId: stripAt(s.ref || s.target) } : { target: s.target || s.ref }), value: s.value ?? "" } };
      if (op === "press" || op === "key") return { tool: "page.press", args: { key: s.key || "Enter" } };
      if (op === "scroll") return { tool: "page.scroll", args: { dy: Number(s.dy ?? 600), dx: Number(s.dx ?? 0) } };
      if (op === "wait") return { tool: "page.wait", args: { ms: Number(s.ms ?? 300) } };
      return { tool: op, args: s };
    });
    res = await callExtensionRelay("page.batch", { steps, tabId }, { ...opts, timeoutMs: 40000 });
  } else if (sub === "press" || sub === "key") {
    res = await callExtensionRelay("page.press", { key: args._[2] || "Enter", tabId }, opts);
  } else if (sub === "scroll") {
    res = await callExtensionRelay("page.scroll", { dy: Number(args._[2] ?? args.dy ?? 600), dx: Number(args.dx ?? 0), tabId }, opts);
  } else if (sub === "shot" || sub === "screenshot") {
    res = await callExtensionRelay("page.screenshot", { tabId, format: args.format || "png" }, opts);
    if (res?.data && (args.out || args._[2])) {
      const outPath = resolve(args.out || args._[2]);
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, Buffer.from(res.data, "base64"));
      console.log(JSON.stringify({ ok: true, tabId: res.tabId, saved: outPath, mimeType: res.mimeType }, null, 2));
      return 0;
    }
  } else {
    throw new Error(`Unknown ext subcommand: ${sub}. Use tabs|open|switch|close|nav|snap|read|click|type|select|press|scroll|shot`);
  }

  console.log(JSON.stringify(res, null, 2));
  return 0;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    console.log(HELP);
    return 0;
  }
  if (args.version || args.v || args.V) {
    const { readManifest, resolveContext } = await import("./install/installer.js");
    const m = readManifest(resolveContext());
    console.log(`agate ${AGATE_VERSION}${m ? ` (installed ${m.version} in ${m.app})` : ""}`);
    return 0;
  }

  const rawCommand = args._[0] ?? "demo";
  const command = COMMAND_ALIASES[rawCommand] ?? rawCommand;
  if (command === "install" || command === "setup") {
    const { install } = await import("./install/installer.js");
    install({}, { force: Boolean(args.force), skill: !args["no-skill"], mcp: !args["no-mcp"], source: typeof args.source === "string" ? args.source : null });
    if (args["with-dexter"]) {
      const { installDexterModel } = await import("./motor/dexter.js");
      const res = await installDexterModel({
        dir: typeof args.dir === "string" ? args.dir : null,
        cpu: Boolean(args.cpu),
        skipModel: Boolean(args["skip-model"]),
      });
      if (!res.ok) throw new Error(res.error || "Optional Dexter-1 install failed");
    }
    return 0;
  }
  if (command === "update" || command === "upgrade") {
    const { update } = await import("./install/installer.js");
    const res = await update({}, { force: Boolean(args.force), check: Boolean(args.check) });
    if (res.updated) {
      // A running bridge with the extension connected: reload the extension so it loads the new files.
      const up = await fetch(`http://127.0.0.1:${DEFAULT_ACP_BRIDGE_PORT}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false);
      if (up) {
        const r = await (await loadMcp()).callExtensionRelay("ext.reload", {}, {}).catch(() => null);
        if (r?.ok) console.log("Reloaded the browser extension.");
      }
    }
    return res.updated || !args.force ? 0 : 1;
  }
  if (command === "uninstall" || command === "remove") {
    const { uninstall } = await import("./install/installer.js");
    uninstall({}, { purge: Boolean(args.purge) });
    return 0;
  }
  if (command === "version") {
    const { readManifest, resolveContext } = await import("./install/installer.js");
    const m = readManifest(resolveContext());
    console.log(`agate ${AGATE_VERSION}${m ? ` (installed ${m.version} in ${m.app})` : ""}`);
    return 0;
  }
  if (command === "model" || command === "models") {
    const sub = String(args._[1] || "list").toLowerCase();
    const target = String(args._[2] || "dexter").toLowerCase();
    const {
      detectDexterInstallation,
      installDexterModel,
      listOptionalModels,
      testDexterModel,
      uninstallDexterModel,
    } = await import("./motor/dexter.js");

    if (sub === "list") {
      const models = await listOptionalModels();
      if (args.json) {
        console.log(JSON.stringify({ role: "optional-local-models", models }, null, 2));
      } else {
        console.log("Optional local models (opt-in add-ons — separate from coding-agent planners like Claude/Codex/OpenCode):");
        for (const m of models) {
          console.log(`- ${m.id} (${m.name}, ${m.hfRepo}) [${m.installed ? "INSTALLED" : "NOT INSTALLED"}]`);
          console.log(`    role:         ${m.role}`);
          console.log(`    purpose:      ${m.summary}`);
          console.log(`    requirements: ${m.requirements}`);
          if (m.installed && m.status?.command) console.log(`    launcher:     ${m.status.command}`);
          else console.log(`    install:      agate model add ${m.id}`);
        }
      }
      return 0;
    }
    if (target !== "dexter" && target !== "dexter-1") {
      throw new Error(`Unknown optional model "${target}". Available optional models: dexter`);
    }
    if (sub === "add" || sub === "install") {
      const res = await installDexterModel({
        dir: typeof args.dir === "string" ? args.dir : null,
        cpu: Boolean(args.cpu),
        skipModel: Boolean(args["skip-model"]),
        registerClaude: Boolean(args["register-claude"]),
      });
      if (args.json) console.log(JSON.stringify(res, null, 2));
      if (!res.ok) throw new Error(res.error || "Failed to install Dexter-1 0.8B");
      return 0;
    }
    if (sub === "remove" || sub === "uninstall") {
      const res = uninstallDexterModel({ dir: typeof args.dir === "string" ? args.dir : null });
      if (args.json) console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    if (sub === "status") {
      const info = await detectDexterInstallation();
      if (args.json) {
        console.log(JSON.stringify(info, null, 2));
      } else {
        console.log(`Optional Local Visual-Motor Model — Dexter-1 0.8B: ${info.available ? "AVAILABLE" : "NOT INSTALLED"} (${info.mode})`);
        if (info.installDir) console.log(`  dir:      ${info.installDir}`);
        if (info.command) console.log(`  launcher: ${info.command}`);
        if (info.serverUrl) console.log(`  server:   ${info.serverUrl} (${info.serverReachable ? "online" : "offline"})`);
        console.log(`  note:     ${info.hint}`);
      }
      return info.available ? 0 : 1;
    }
    if (sub === "test") {
      const res = await testDexterModel({ skipDrawnScreen: Boolean(args["skip-gpu"]) });
      if (args.json) console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    throw new Error("Usage: agate model [list | add dexter | status [dexter] | test [dexter] | remove dexter]");
  }
  if (command === "dexter") {
    const sub = String(args._[1] || "status").toLowerCase();
    const {
      detectDexterInstallation,
      DexterMotorClient,
      installDexterModel,
      testDexterModel,
      uninstallDexterModel,
    } = await import("./motor/dexter.js");
    if (sub === "install" || sub === "add") {
      const res = await installDexterModel({
        dir: typeof args.dir === "string" ? args.dir : null,
        cpu: Boolean(args.cpu),
        skipModel: Boolean(args["skip-model"]),
        registerClaude: Boolean(args["register-claude"]),
      });
      if (!res.ok) throw new Error(res.error || "Failed to install Dexter-1 0.8B");
      return 0;
    }
    if (sub === "uninstall" || sub === "remove") {
      uninstallDexterModel({ dir: typeof args.dir === "string" ? args.dir : null });
      return 0;
    }
    if (sub === "test") {
      const res = await testDexterModel({ skipDrawnScreen: Boolean(args["skip-gpu"]) });
      if (args.json) console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (sub === "status") {
      const info = await detectDexterInstallation();
      if (args.json) {
        console.log(JSON.stringify(info, null, 2));
      } else {
        console.log(`Optional Local Visual-Motor Model — Dexter-1 0.8B: ${info.available ? "AVAILABLE" : "NOT INSTALLED"} (${info.mode})`);
        if (info.installDir) console.log(`  dir:      ${info.installDir}`);
        if (info.command) console.log(`  launcher: ${info.command}`);
        if (info.serverUrl) console.log(`  server:   ${info.serverUrl} (${info.serverReachable ? "online" : "offline"})`);
        console.log(`  note:     ${info.hint}`);
      }
      return info.available ? 0 : 1;
    }
    if (sub === "act") {
      const instruction = args._.slice(2).join(" ").trim();
      if (!instruction) throw new Error('Usage: agate dexter act "<short mouse instruction>"');
      const info = await detectDexterInstallation();
      if (!info.available || !info.command) {
        throw new Error(`Dexter-1 0.8B is not installed. ${info.hint}`);
      }
      const client = new DexterMotorClient({ command: info.command, args: info.args });
      try {
        const res = await client.act({ instruction, window: args.window });
        console.log(JSON.stringify(res, null, 2));
        return res.ok ? 0 : 1;
      } finally {
        await client.close();
      }
    }
    throw new Error("Usage: agate dexter [status | install | test | act <instruction> | uninstall]");
  }
  if (command === "atlas") {
    const sub = String(args._[1] || "list").toLowerCase();
    const { SiteAtlas } = await import("./core/site-atlas.js");
    const atlas = new SiteAtlas();
    if (sub === "list") {
      const origins = atlas.listOrigins();
      if (args.json) {
        console.log(JSON.stringify({ origins }, null, 2));
      } else if (!origins.length) {
        console.log("Site Atlas is empty.");
      } else {
        for (const o of origins) {
          console.log(`${o.origin} (${o.affordances.length} affordances${o.limit ? `, 429 limit ${o.limit.retryAfterSec}s` : ""})`);
          for (const a of o.affordances) console.log(`  - ${a.kind}: ${a.locator} (${a.source}, conf=${a.confidence})`);
        }
      }
      return 0;
    }
    if (sub === "clear") {
      const res = atlas.clearOrigin(args._[2] || null);
      console.log(`Cleared ${res.deleted} origin(s) from Site Atlas.`);
      return 0;
    }
    throw new Error("Usage: agate atlas [list | clear [origin]]");
  }
  if (command === "skill") {
    console.log(await readFile(SKILL_PATH, "utf8"));
    return 0;
  }
  if (command === "read-doc" || command === "extract-doc") {
    const filePath = args._[1];
    if (!filePath) throw new Error("Usage: agate read-doc <path-to-pdf-or-docx> [--max-chars 16000] [--json]");
    const absPath = resolve(filePath);
    const buf = await readFile(absPath);
    const res = (await loadDocExtract()).extractDocumentText(buf, {
      fileName: basename(absPath),
      mimeType: (await loadMcp()).inferMimeType(absPath),
      maxChars: Number(args["max-chars"] || 16000),
    });
    if (args.json) {
      console.log(JSON.stringify({ file: absPath, ...res }, null, 2));
    } else if (res.ok) {
      console.log(res.text);
    } else {
      throw new Error(res.note || `Could not extract text from ${absPath}`);
    }
    return 0;
  }
  if (command === "mcp") {
    const bridgeUrl = args["bridge-url"] || `http://127.0.0.1:${args.port ?? DEFAULT_ACP_BRIDGE_PORT}`;
    await (await loadMcp()).startMcpServer({ bridgeUrl });
    return 0;
  }
  if (command === "ext") {
    return commandExt(args);
  }
  if (command === "adapters") {
    for (const info of (await loadAdapters()).listAdapters()) {
      console.log(`- ${info.id} [${info.status}] — ${info.name}`);
      console.log(`    control:    ${info.controlPath}`);
      console.log(`    perception: ${info.perceptionPath}`);
      console.log(`    takeover:   ${info.takeoverStyle}`);
      console.log(`    evidence:   ${info.evidence}`);
    }
    return 0;
  }
  if (command === "smoke") {
    await (await loadSmoke()).runSmokeSuite({ headed: Boolean(args.headed) });
    return 0;
  }
  if (command === "serve") {
    const server = await (await loadDemoServer()).startDemoServer({ port: Number(args.port ?? 4173) });
    console.log(`Demo page: ${server.url}`);
    await new Promise((done) => process.on("SIGINT", done));
    await server.close();
    return 0;
  }
  if (command === "bridge") {
    const port = Number(args.port ?? DEFAULT_ACP_BRIDGE_PORT);
    const provider = args.provider ?? "opencode";
    const model = args.model ?? DEFAULT_ACP_BRIDGE_MODEL;
    // Keep the local bridge server alive across aborted requests or transient child errors until PowerShell is closed
    process.on("uncaughtException", (err) => {
      console.error("[bridge] Caught error (bridge staying online):", err?.message || err);
    });
    process.on("unhandledRejection", (err) => {
      console.error("[bridge] Handled async rejection (bridge staying online):", err?.message || err);
    });
    console.log(`Starting Agate v${AGATE_VERSION} bridge on http://127.0.0.1:${port}...`);
    const bridge = await (await loadBridge()).startAcpBridge({
      port,
      provider,
      model,
      warmOnStart: !args["no-warm"],
    });
    const detected = (bridge.providers ?? [])
      .filter((p) => p.installed)
      .map((p) => `${p.name} (${p.models.length} models)`)
      .join(", ");
    console.log(
      `Agate bridge ready at ${bridge.url} | active=${bridge.provider}:${bridge.model}${bridge.warmMs !== null ? ` | warmed in ${bridge.warmMs}ms` : ""}`,
    );
    console.log(`Detected agents: ${detected || "(none found on PATH)"}`);
    console.log("Endpoints: GET /health, GET /providers, POST /decide, POST /qa, POST /reset, GET /relay/poll, POST /relay/command (Ctrl+C to stop)");
    await new Promise((done) => {
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
    await bridge.close();
    return 0;
  }
  if (command === "demo") {
    const server = args.url ? null : await (await loadDemoServer()).startDemoServer({ port: Number(args.port ?? 0) });
    return executeRun(args, {
      url: args.url ?? server.url,
      task: args.task ?? "Fill in the signup form and submit it",
      server,
    });
  }
  if (command === "run") {
    if (!args.url || !args.task) throw new Error('The "run" command requires --url <url> and --task <text>');
    return executeRun(args, { url: args.url, task: args.task });
  }
  if (command === "ask") {
    return commandAsk(args);
  }
  if (DAEMON_COMMANDS.has(command)) {
    return commandDaemon(command, args);
  }

  console.log(HELP);
  return 1;
}

const isDirectRun = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return true;
  }
})();

if (isDirectRun) {
  main()
    .then((code) => {
      process.exitCode = code ?? 0;
    })
    .catch((error) => {
      console.error(`\n${error.name ?? "Error"}: ${error.message}`);
      if (process.env.DEBUG) console.error(error.stack);
      process.exitCode = 1;
    });
}
