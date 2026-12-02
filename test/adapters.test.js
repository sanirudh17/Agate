import test from "node:test";
import assert from "node:assert/strict";
import { resolveAdapter, listAdapters } from "../src/adapters/index.js";
import { AdapterError } from "../src/core/errors.js";
import { FakeDriver } from "./helpers/fake-driver.js";

test("listAdapters returns all 5 adapters with honest status flags", () => {
  const infos = listAdapters();
  const byId = Object.fromEntries(infos.map((i) => [i.id, i]));
  assert.equal(byId.aside.status, "CONFIRMED");
  assert.equal(byId.comet.status, "CONFIRMED");
  assert.equal(byId.universal.status, "CONFIRMED");
  assert.equal(byId.agate.status, "INFERRED");
  assert.equal(byId.dia.status, "UNKNOWN");
  assert.equal(byId.dia.analyzed, false);
});

test("AsideAdapter uses DOM automation events, Agent Tabs isolation, selection, and screencast preview", async () => {
  const driver = new FakeDriver();
  const aside = resolveAdapter("aside", { driver });

  const obs = await aside.observe({ includeScreenshot: true });
  assert.equal(obs.meta.adapter, "aside");
  assert.equal(obs.selection.text, "Create your workspace");
  assert.match(obs.previewStream.transport, /Page\.startScreencast/);

  await aside.act({ tool: "page.type", args: { elementId: "e1", text: "Ada" } });
  await aside.act({ tool: "page.click", args: { elementId: "e4" } });
  await aside.act({ tool: "page.press", args: { key: "Enter" } });
  await aside.act({ tool: "page.scroll", args: { dx: 0, dy: 200 } });

  assert.ok(driver.calls.every((c) => c.mode === "dom-automation"));

  const frames = [];
  await aside.startPreviewStream((f) => frames.push(f));
  await aside.stopPreviewStream();
  assert.equal(frames.length, 1);

  const dl = await aside.act({ tool: "browser.waitForDownload", args: {} });
  assert.equal(dl.filename, "report.pdf");
});

test("CometAdapter perceives DOMSnapshot + AXTree + JPEG screenshot and acts via CDP Input.*", async () => {
  const driver = new FakeDriver();
  const comet = resolveAdapter("comet", { driver });

  const obs = await comet.observe();
  assert.equal(obs.meta.adapter, "comet");
  assert.ok(obs.domSnapshot);
  assert.ok(obs.axSummary);
  assert.equal(obs.screenshot.format, "jpeg");

  await comet.act({ tool: "page.click", args: { elementId: "e4" } });
  await comet.act({ tool: "page.type", args: { elementId: "e1", text: "Ada" } });
  await comet.act({ tool: "page.scroll", args: { dx: 0, dy: 300 } });
  assert.ok(driver.calls.every((c) => c.mode === "cdp"));

  const fakeSession = { on() {}, togglePause() {}, stop() {} };
  const overlay = await comet.takeover(fakeSession);
  assert.equal(overlay.variant, "comet");
  assert.equal(overlay.blockInput, true);
  assert.equal(driver.interceptFileChooser, true);
});

test("AgateAdapter (default) still resolves the old trycua/trikuwa names, flags INFERRED, and supports clickAt", async () => {
  const driver = new FakeDriver();
  assert.equal(resolveAdapter("trycua", { driver }).identity().id, "agate");
  assert.equal(resolveAdapter(undefined, { driver }).identity().id, "agate");
  const tri = resolveAdapter("trikuwa", { driver });
  assert.equal(tri.identity().id, "agate");
  assert.equal(tri.identity().status, "INFERRED");

  const obs = await tri.observe();
  assert.equal(obs.meta.adapter, "agate");
  assert.ok(obs.axSummary);
  assert.ok(obs.screenshot);

  await tri.act({ tool: "page.clickAt", args: { x: 100, y: 220 } });
  assert.deepEqual(driver.calls.at(-1), { op: "clickPoint", x: 100, y: 220, button: "left", clickCount: 1 });
});

test("DiaAdapter explicitly discloses UNKNOWN status without invented behavior", async () => {
  const driver = new FakeDriver();
  const dia = resolveAdapter("dia", { driver });
  const obs = await dia.observe();
  assert.equal(obs.meta.status, "UNKNOWN");
  assert.equal(obs.meta.unknown, true);
  assert.match(obs.meta.warning, /universal CDP fallback/i);

  assert.throws(() => resolveAdapter("nonexistent", { driver }), AdapterError);
});
