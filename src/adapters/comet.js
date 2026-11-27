import { BaseAdapter } from "./base.js";

/**
 * Full-CDP browser adapter with DOMSnapshot + AXTree + JPEG perception and input-blocking takeover.
 *
 * - Perception: concurrent DOMSnapshot.captureSnapshot + Accessibility.getFullAXTree +
 *   Page.captureScreenshot (JPEG quality 75, fromSurface, optimizeForSpeed) + DOM descriptors
 *   & pageFacts (devicePixelRatio, origin, readyState).
 * - Control: pure CDP `Input.dispatchMouseEvent` (including `mouseWheel`),
 *   `Input.dispatchKeyEvent`, and `Input.insertText`, plus file-chooser interception.
 * - Takeover: full-page glow border, pause/resume pill, and capture-phase blocking
 *   of trusted user input (`blockInput: true`).
 */
export class CometAdapter extends BaseAdapter {
  identity() {
    return {
      id: "comet",
      name: "Comet CDP Adapter",
      status: "CONFIRMED",
      analyzed: true,
      blockInput: true,
      defaultLabel: "Agate is working",
      controlPath: "CDP Input.dispatchMouseEvent (incl. mouseWheel) / Input.dispatchKeyEvent / Input.insertText",
      perceptionPath: "DOMSnapshot.captureSnapshot + Accessibility.getFullAXTree + Page.captureScreenshot (JPEG q75) + pageFacts",
      takeoverStyle: "Animated glow border + Pause/Resume pill + trusted input blocking",
      evidence: "Full CDP perception & Input.* execution profile",
    };
  }

  async observe({ includeScreenshot = true } = {}) {
    const obs = await this.driver.observe({
      includeAx: true,
      includeDomSnapshot: true,
      includeScreenshot,
      screenshotOptions: {
        format: "jpeg",
        quality: 75,
        fromSurface: true,
        optimizeForSpeed: true,
      },
    });
    return {
      ...obs,
      meta: {
        adapter: "comet",
        status: "CONFIRMED",
      },
    };
  }

  async takeover(session, overrides = {}) {
    if (typeof this.driver.setInterceptFileChooser === "function") {
      await this.driver.setInterceptFileChooser(true).catch(() => {});
    }
    return super.takeover(session, overrides);
  }
}
