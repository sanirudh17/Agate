import { BaseAdapter } from "./base.js";

/**
 * Computer-use adapter combining dual AXTree + vision perception and
 * non-disruptive browser + desktop control over CDP Input.*.
 */
export class TryCuaAdapter extends BaseAdapter {
  constructor({ driver, osWorker = null, allowOsInput = false, blockInput, label, logger } = {}) {
    super({ driver, blockInput, label, logger });
    this.osWorker = osWorker;
    this.allowOsInput = Boolean(allowOsInput);
  }

  identity() {
    return {
      id: "trycua",
      aliases: ["trikuwa", "tri-kuwa"],
      name: "TryCua (CUA) Adapter",
      status: "INFERRED",
      analyzed: false,
      blockInput: false,
      defaultLabel: "Agent is taking over",
      controlPath: "CDP Input.* (elementId + coordinate clickAt + mouseWheel) + Win32 SendInput desktop worker (permission-gated)",
      perceptionPath: "Parallel Accessibility.getFullAXTree + DOMSnapshot + DOM descriptors + fast JPEG screenshot + optional OS window list",
      takeoverStyle: "Non-disruptive CUA status badge (blockInput: false by default so user workstation stays responsive)",
      evidence: "Dual AXTree + vision computer-use adapter over CDP Input.*",
    };
  }

  async observe({
    includeScreenshot = true,
    includeAx = true,
    includeDomSnapshot = true,
    includeOsWindows = false,
  } = {}) {
    const [browserObs, osWindows] = await Promise.all([
      this.driver.observe({
        includeAx,
        includeDomSnapshot,
        includeScreenshot,
        screenshotOptions: {
          format: "jpeg",
          quality: 70,
          fromSurface: true,
          optimizeForSpeed: true,
        },
      }),
      includeOsWindows && this.allowOsInput && this.osWorker
        ? this.osWorker.call("windows", {}).catch(() => null)
        : Promise.resolve(null),
    ]);

    return {
      ...browserObs,
      ...(osWindows?.windows ? { osDesktop: { windows: osWindows.windows } } : {}),
      meta: {
        adapter: "trycua",
        status: "INFERRED",
        osInputEnabled: this.allowOsInput,
      },
    };
  }
}
