import { BaseAdapter } from "./base.js";

export const DIA_INSTALL_PATH = null;

/**
 * Universal fallback adapter placeholder (no proprietary browser assumptions).
 * Explicitly flags `status: "UNKNOWN"` / `analyzed: false` and delegates to
 * the universal CDP fallback.
 */
export class DiaAdapter extends BaseAdapter {
  identity() {
    return {
      id: "dia",
      name: "Fallback Adapter (UNKNOWN)",
      status: "UNKNOWN",
      analyzed: false,
      installPath: DIA_INSTALL_PATH,
      blockInput: false,
      defaultLabel: "Universal CDP fallback",
      controlPath: "UNKNOWN (running universal CDP Input.* fallback)",
      perceptionPath: "UNKNOWN (running universal DOM + AXTree CDP fallback)",
      takeoverStyle: "UNKNOWN (running non-blocking status pill disclosing UNKNOWN status)",
      evidence: "Universal CDP fallback — no proprietary internals assumed.",
    };
  }

  async observe({ includeScreenshot = false, includeAx = true } = {}) {
    const obs = await this.driver.observe({
      includeAx,
      includeDomSnapshot: false,
      includeScreenshot,
      screenshotOptions: { format: "jpeg", quality: 75, fromSurface: true, optimizeForSpeed: true },
    });

    return {
      ...obs,
      meta: {
        adapter: "dia",
        status: "UNKNOWN",
        unknown: true,
        analyzed: false,
        warning:
          "No product-specific adapter internals configured; running universal CDP fallback.",
      },
    };
  }
}
