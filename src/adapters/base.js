import { AdapterError } from "../core/errors.js";
import { executeBrowserVisualAct } from "../motor/dexter.js";

/** Wire session state changes and page overlay control buttons without polling. */
export function installSessionOverlay(driver, session, { variant, label, blockInput } = {}) {
  const states = {
    running: ["working", label],
    paused: ["paused", "Paused — the page is yours"],
    stopped: ["stopped", "Stopped"],
    done: ["done", "Task complete"],
    failed: ["stopped", "Agent failed"],
  };

  const onState = ({ next }) => {
    const [state, message] = states[next] ?? [];
    if (state && typeof driver.setOverlayState === "function") {
      void driver.setOverlayState(state, message).catch(() => {});
    }
  };
  session?.on?.("state", onState);

  if (typeof driver.installOverlay !== "function") {
    return Promise.resolve({ ok: false, skipped: true });
  }

  return driver.installOverlay(
    (message) => {
      if (!session) return;
      if (message?.type === "toggle") session.togglePause();
      else if (message?.type === "stop") session.stop("stopped from the page overlay");
    },
    { variant, label, blockInput },
  );
}

/** Shared base class for all product adapters. */
export class BaseAdapter {
  constructor({ driver, blockInput, label, logger = console } = {}) {
    if (!driver) throw new TypeError(`${this.constructor.name} requires a browser driver`);
    this.driver = driver;
    this.blockInput = blockInput;
    this.label = label;
    this.logger = logger;
  }

  identity() {
    throw new Error(`${this.constructor.name} must implement identity()`);
  }

  async observe(_options = {}) {
    throw new Error(`${this.constructor.name} must implement observe()`);
  }

  /** Default CDP Input.* action router; product adapters override only what differs. */
  async act(action) {
    const tool = action?.tool;
    const args = action?.args ?? {};
    switch (tool) {
      case "tabs.list":
        return { ok: true, tabs: await this.driver.listTabs() };
      case "tabs.open":
        await this.driver.open(args.url);
        return { ok: true, url: args.url, navigated: true };
      case "tabs.activate":
        return this.driver.activateTab(args.targetId);
      case "tabs.close":
        return this.driver.closeTab(args.targetId);
      case "page.navigate":
        return typeof this.driver.navigate === "function"
          ? this.driver.navigate(args.url)
          : (await this.driver.open(args.url), { ok: true, url: args.url, navigated: true });
      case "page.click":
        return this.driver.click(args.elementId);
      case "page.clickAt":
        return this.driver.clickPoint(args.x, args.y, {
          button: args.button ?? "left",
          clickCount: args.clickCount ?? 1,
        });
      case "page.hover":
        return this.driver.hover(args.elementId ?? { x: args.x, y: args.y });
      case "page.drag":
        return this.driver.dragPath(args.path);
      case "page.visualAct":
        return executeBrowserVisualAct(this.driver, args.instruction, {
          maxSeconds: Number(args.maxSeconds) || 15,
        });
      case "page.type":
        return this.driver.type(args.elementId, args.text, {
          clear: args.clear !== false,
          submit: Boolean(args.submit),
        });
      case "page.select":
        return this.driver.selectOption(args.elementId, args.value);
      case "page.press":
        return this.driver.press(args.key);
      case "page.scroll":
        return this.driver.scroll(args.dx ?? 0, args.dy ?? 600);
      case "page.find":
        return typeof this.driver.findText === "function"
          ? this.driver.findText(args.query, { maxMatches: args.maxMatches })
          : { ok: false, error: "findText unsupported by driver" };
      case "page.wait":
        return typeof this.driver.waitFor === "function"
          ? this.driver.waitFor(args)
          : { ok: true, matched: true, waitedMs: 0 };
      case "page.read":
      case "page.getText": {
        const full = String((await this.driver.getText()) ?? "");
        const offset = Math.max(0, Number(args.offset) || 0);
        const slice = full.slice(offset, offset + 12000);
        return {
          ok: true,
          text: slice,
          length: full.length,
          offset,
          truncated: offset + slice.length < full.length,
          ...(offset + slice.length < full.length ? { nextOffset: offset + slice.length } : {}),
        };
      }
      case "page.screenshot": {
        const shot = await this.screenshot();
        return {
          ok: true,
          format: shot.format,
          bytes: shot.bytes,
          dataLength: shot.data?.length ?? 0,
        };
      }
      default:
        throw new AdapterError(`Unsupported action "${tool}"`, this.identity().id);
    }
  }

  async screenshot(options) {
    return this.driver.screenshot(options);
  }

  async takeover(session, overrides = {}) {
    const info = this.identity();
    return installSessionOverlay(this.driver, session, {
      variant: info.id,
      label: overrides.label ?? this.label ?? info.defaultLabel,
      blockInput:
        typeof overrides.blockInput === "boolean"
          ? overrides.blockInput
          : typeof this.blockInput === "boolean"
            ? this.blockInput
            : info.blockInput,
    });
  }

  async setOverlayState(state, message) {
    return this.driver.setOverlayState?.(state, message) ?? { ok: false };
  }

  extraTools() {
    return [];
  }

  tools() {
    return [...createAdapterTools(this), ...this.extraTools()];
  }

  async close() {
    await this.driver.close?.();
  }
}

/** Build the universal model-facing tool surface routed through `adapter.act()`. */
export function createAdapterTools(adapter) {
  const run = (tool, args) => adapter.act({ tool, args });

  return [
    {
      name: "tabs.list",
      description: "List open browser tabs with target ids, titles, URLs, and ownership.",
      input: { type: "object", properties: {} },
      handler: () => run("tabs.list", {}),
    },
    {
      name: "tabs.open",
      description: "Open a new agent-owned tab at a URL and wait for it to load.",
      input: {
        type: "object",
        properties: { url: { type: "string", minLength: 1 } },
        required: ["url"],
      },
      handler: (args) => run("tabs.open", args),
    },
    {
      name: "tabs.activate",
      description: "Switch focus to an existing browser tab by targetId.",
      input: {
        type: "object",
        properties: { targetId: { type: "string", minLength: 1 } },
        required: ["targetId"],
      },
      handler: (args) => run("tabs.activate", args),
    },
    {
      name: "tabs.close",
      description: "Close a browser tab by targetId.",
      input: {
        type: "object",
        properties: { targetId: { type: "string", minLength: 1 } },
        required: ["targetId"],
      },
      handler: (args) => run("tabs.close", args),
    },
    {
      name: "page.navigate",
      description: "Navigate the current tab directly to a URL and wait for it to load.",
      input: {
        type: "object",
        properties: { url: { type: "string", minLength: 1 } },
        required: ["url"],
      },
      handler: (args) => run("page.navigate", args),
    },
    {
      name: "page.click",
      description: "Click an interactive element on the current page by its element id.",
      input: {
        type: "object",
        properties: { elementId: { type: "string", minLength: 1 } },
        required: ["elementId"],
      },
      handler: (args) => run("page.click", args),
    },
    {
      name: "page.clickAt",
      description: "Click viewport coordinates (x, y) via real CDP mouse input (visual-browse fallback).",
      input: {
        type: "object",
        properties: {
          x: { type: "number" },
          y: { type: "number" },
          button: { type: "string", enum: ["left", "right", "middle"] },
          clickCount: { type: "integer" },
        },
        required: ["x", "y"],
      },
      handler: (args) => run("page.clickAt", args),
    },
    {
      name: "page.hover",
      description: "Hover over an element id or viewport coordinates (x, y) without clicking.",
      input: {
        type: "object",
        properties: {
          elementId: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
        },
      },
      handler: (args) => run("page.hover", args),
    },
    {
      name: "page.drag",
      description: "Drag across viewport {x, y} points (visual-browse canvas/slider fallback).",
      input: {
        type: "object",
        properties: {
          path: {
            type: "array",
            items: {
              type: "object",
              properties: { x: { type: "number" }, y: { type: "number" } },
              required: ["x", "y"],
            },
          },
        },
        required: ["path"],
      },
      handler: (args) => run("page.drag", args),
    },
    {
      name: "page.visualAct",
      description:
        "Delegate a short pixel-level click or drag instruction (e.g. 'click Apply' or 'drag slider to 75%') on canvas/WebGL/non-DOM UI to the optional local Dexter-1 0.8B visual-motor model strictly inside the browser tab.",
      input: {
        type: "object",
        properties: {
          instruction: { type: "string", minLength: 1 },
          maxSeconds: { type: "number" },
        },
        required: ["instruction"],
      },
      handler: (args) => run("page.visualAct", args),
    },
    {
      name: "page.type",
      description:
        "Focus an input/textarea/contenteditable and enter text. Set submit=true to press Enter afterwards.",
      input: {
        type: "object",
        properties: {
          elementId: { type: "string", minLength: 1 },
          text: { type: "string" },
          clear: { type: "boolean" },
          submit: { type: "boolean" },
        },
        required: ["elementId", "text"],
      },
      handler: (args) => run("page.type", args),
    },
    {
      name: "page.select",
      description: "Choose an option in a <select> by value or visible label.",
      input: {
        type: "object",
        properties: {
          elementId: { type: "string", minLength: 1 },
          value: { type: "string", minLength: 1 },
        },
        required: ["elementId", "value"],
      },
      handler: (args) => run("page.select", args),
    },
    {
      name: "page.press",
      description: "Press a key or chord (Enter, Tab, Escape, ArrowDown, Space, Ctrl+L, a-z, 0-9).",
      input: {
        type: "object",
        properties: { key: { type: "string", minLength: 1 } },
        required: ["key"],
      },
      handler: (args) => run("page.press", args),
    },
    {
      name: "page.scroll",
      description: "Scroll the page by pixel offsets dx, dy.",
      input: {
        type: "object",
        properties: {
          dx: { type: "number" },
          dy: { type: "number" },
        },
      },
      handler: (args) => run("page.scroll", args),
    },
    {
      name: "page.find",
      description: "Search the full page text for a keyword or phrase and return matching snippets.",
      input: {
        type: "object",
        properties: { query: { type: "string", minLength: 1 }, maxMatches: { type: "integer" } },
        required: ["query"],
      },
      handler: (args) => run("page.find", args),
    },
    {
      name: "page.wait",
      description: "Wait for text or selector to appear, or for textGone / hidden selector to disappear.",
      input: {
        type: "object",
        properties: {
          text: { type: "string" },
          textGone: { type: "string" },
          selector: { type: "string" },
          hidden: { type: "boolean" },
          timeoutMs: { type: "integer" },
        },
      },
      handler: (args) => run("page.wait", args),
    },
    {
      name: "page.read",
      description: "Read the visible text of the current page (pass offset for long pages).",
      input: { type: "object", properties: { offset: { type: "integer" } } },
      handler: (args) => run("page.read", args),
    },
    {
      name: "page.getText",
      description: "Read the visible innerText of the current page.",
      input: { type: "object", properties: {} },
      handler: () => run("page.getText", {}),
    },
    {
      name: "page.screenshot",
      description: "Capture a screenshot of the current viewport.",
      input: { type: "object", properties: {} },
      handler: () => run("page.screenshot", {}),
    },
  ];
}
