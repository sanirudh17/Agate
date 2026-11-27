import { BaseAdapter } from "./base.js";

/**
 * Universal fallback/baseline adapter:
 * parallel DOM descriptors + Accessibility tree + optional screenshot over CDP Input.*.
 */
export class UniversalAdapter extends BaseAdapter {
  identity() {
    return {
      id: "universal",
      name: "Universal CDP Adapter",
      status: "CONFIRMED",
      analyzed: true,
      blockInput: false,
      defaultLabel: "Universal agent is working",
      controlPath: "CDP Input.dispatchMouseEvent / dispatchKeyEvent / insertText + mouseWheel",
      perceptionPath: "DOM descriptors + Accessibility.getFullAXTree + optional Page.captureScreenshot",
      takeoverStyle: "Non-blocking status pill with Pause/Resume + Stop",
      evidence: "Built on confirmed W3C/Chrome DevTools Protocol domains",
    };
  }

  async observe({ includeScreenshot = false, includeAx = true, includeDomSnapshot = false } = {}) {
    const obs = await this.driver.observe({
      includeAx,
      includeDomSnapshot,
      includeScreenshot,
      screenshotOptions: { format: "jpeg", quality: 75, fromSurface: true, optimizeForSpeed: true },
    });
    return {
      ...obs,
      meta: {
        adapter: "universal",
        status: "CONFIRMED",
      },
    };
  }
}
