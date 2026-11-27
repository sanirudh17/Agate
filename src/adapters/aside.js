import { BaseAdapter } from "./base.js";

/**
 * DOM-automation browser adapter with tab-group isolation and screencast previews.
 *
 * - Perception: DOM element descriptors ({selector, tag, role, text, alt, src, rect}),
 *   user selection context, optional ARIA fallback (`getFullAXTree`), and
 *   screencast preview stream (`Page.startScreencast`).
 * - Control: content-script DOM automation events (pointer/mouse/beforeinput/
 *   InputEvent/KeyboardEvent) plus Agent Tabs ownership isolation and `waitForDownload`.
 * - Takeover: structural isolation ("Agent Tabs" pill, NO full-page glow,
 *   NO trusted input blocking).
 */
export class AsideAdapter extends BaseAdapter {
  #previewStreaming = false;

  identity() {
    return {
      id: "aside",
      name: "Aside Adapter",
      status: "CONFIRMED",
      analyzed: true,
      blockInput: false,
      defaultLabel: "Agent Tabs",
      controlPath: "Content-script-style DOM automation (pointer/mouse/beforeinput/KeyboardEvent) + Agent Tabs group",
      perceptionPath: "DOM descriptors + live selection + ARIA fallback + Page.startScreencast",
      takeoverStyle: "Structural isolation in Agent Tabs (no full-page glow, no input blocking)",
      evidence: "DOM automation + tab-group isolation profile",
    };
  }

  async observe({ includeScreenshot = false, includeAx = false } = {}) {
    const dom = await this.driver.collectDomDescriptors();
    const needsAriaFallback = includeAx || !dom.elements?.length;
    const [ariaFallback, shot] = await Promise.all([
      needsAriaFallback ? this.driver.captureAxTree().catch(() => null) : Promise.resolve(null),
      includeScreenshot
        ? this.driver.screenshot({ format: "jpeg", quality: 75, optimizeForSpeed: true }).catch(() => null)
        : Promise.resolve(null),
    ]);

    return {
      ...dom,
      ...(ariaFallback ? { ariaFallback, axSummary: ariaFallback } : {}),
      ...(shot ? { screenshot: shot } : {}),
      previewStream: {
        active: this.#previewStreaming,
        transport: "CDP Page.startScreencast (counterpart to chrome.tabCapture.getMediaStreamId)",
      },
      meta: {
        adapter: "aside",
        status: "CONFIRMED",
        agentOwned: this.driver.ownsTarget?.(this.driver.targetId) ?? false,
        agentGroupCount: this.driver.aiTabsGroup?.size ?? 0,
      },
    };
  }

  async startPreviewStream(onFrame, options) {
    const res = await this.driver.startScreencast(onFrame, options);
    this.#previewStreaming = Boolean(res?.streaming);
    return res;
  }

  async stopPreviewStream() {
    const res = await this.driver.stopScreencast();
    this.#previewStreaming = false;
    return res;
  }

  async act(action) {
    const tool = action?.tool;
    const args = action?.args ?? {};
    switch (tool) {
      case "tabs.open":
        await this.driver.open(args.url, { agentOwned: true, group: true });
        return { ok: true, url: args.url, groupName: "Agent Tabs", navigated: true };
      case "page.click":
        return this.driver.domClick(args.elementId);
      case "page.type":
        return this.driver.domType(args.elementId, args.text, {
          clear: args.clear !== false,
          submit: Boolean(args.submit),
        });
      case "page.press":
        return this.driver.domPress(args.key);
      case "page.scroll":
        return this.driver.domScroll(args.dx ?? 0, args.dy ?? 600);
      case "tabs.clearAgentGroup":
        return this.driver.clearAiTabsGroup(args.keepTargetIds ?? []);
      case "browser.waitForDownload":
        return this.driver.waitForDownload(args);
      default:
        return super.act(action);
    }
  }

  async takeover(session, overrides = {}) {
    if (this.driver.targetId && typeof this.driver.ensureTabInAiTabsGroup === "function") {
      this.driver.ensureTabInAiTabsGroup(this.driver.targetId);
    }
    return super.takeover(session, overrides);
  }

  extraTools() {
    return [
      {
        name: "tabs.clearAgentGroup",
        description: "Close agent-owned tabs in the Agent Tabs group (Aside.clearAiTabsGroup counterpart).",
        input: {
          type: "object",
          properties: {
            keepTargetIds: { type: "array", items: { type: "string" } },
          },
        },
        handler: (args) => this.act({ tool: "tabs.clearAgentGroup", args }),
      },
      {
        name: "browser.waitForDownload",
        description: "Wait event-driven for a browser download to finish (Aside.waitForDownload counterpart).",
        input: {
          type: "object",
          properties: {
            timeoutMs: { type: "number" },
            expectedFilename: { type: "string" },
          },
        },
        handler: (args) => this.act({ tool: "browser.waitForDownload", args }),
      },
    ];
  }
}
