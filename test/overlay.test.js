import test from "node:test";
import assert from "node:assert/strict";
import { buildOverlayScript, OVERLAY_REMOVE_SCRIPT, OVERLAY_VARIANTS } from "../src/browser/overlay.js";

test("all five overlay variants compile as valid JS with distinct product behaviors", () => {
  for (const variant of Object.keys(OVERLAY_VARIANTS)) {
    const script = buildOverlayScript({ variant });
    assert.doesNotThrow(() => new Function(script), `${variant} overlay script failed syntax check`);
    assert.match(script, /__agentControl/);
  }
  assert.doesNotThrow(() => new Function(OVERLAY_REMOVE_SCRIPT));

  const comet = buildOverlayScript({ variant: "comet" });
  assert.match(comet, /window\.__agentBlockInput = true/);
  assert.match(comet, /const SHOW_GLOW = true/);
  assert.doesNotMatch(comet, /innerHTML/, "Overlay must avoid innerHTML for Trusted Types CSP sites like accounts.google.com");
  assert.match(comet, /Agate is taking over/);
  assert.match(comet, /icon-btn/);

  const aside = buildOverlayScript({ variant: "aside" });
  assert.match(aside, /window\.__agentBlockInput = false/);
  assert.match(aside, /const SHOW_GLOW = false/);
  assert.match(aside, /Agate is taking over/);

  const dia = buildOverlayScript({ variant: "dia" });
  assert.match(dia, /Agate is taking over/);
});
