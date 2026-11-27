import test from "node:test";
import assert from "node:assert/strict";
import { createComputerUseTools, parseKeyChord } from "../src/os/computer-use.js";
import { ToolRegistry } from "../src/core/tools.js";
import { PermissionError } from "../src/core/errors.js";

test("parseKeyChord parses modifier chords and single keys", () => {
  const ctrlL = parseKeyChord("Ctrl+L");
  assert.deepEqual(ctrlL.modifiers, [0x11]);
  assert.equal(ctrlL.vk, 76);

  const altTab = parseKeyChord("Alt+Tab");
  assert.deepEqual(altTab.modifiers, [0x12]);
  assert.equal(altTab.vk, 0x09);

  const enter = parseKeyChord("Enter");
  assert.deepEqual(enter.modifiers, []);
  assert.equal(enter.vk, 0x0d);

  assert.throws(() => parseKeyChord("NotARealKey"), /Unsupported OS key/);
});

test("OS tools enforce permission gate and support UIA snapshot/clickRef/fillRef/STALE_REF", async () => {
  const calls = [];
  const fakeWorker = {
    async call(op, payload) {
      calls.push({ op, payload });
      if (op === "windows") {
        return { ok: true, windows: [{ hwnd: 1, title: "Chrome", x: 0, y: 0, width: 1280, height: 900 }] };
      }
      if (op === "snapshot") {
        return {
          ok: true,
          gen: 1,
          windowTitle: "Notepad",
          elements: [{ ref: "@d1", role: "Edit", name: "Text Editor", patterns: ["Value"] }],
        };
      }
      if (op === "clickRef" && payload.ref === "@d99") {
        return { ok: false, code: "STALE_REF", error: "STALE_REF: Desktop ref @d99 not found" };
      }
      return { ok: true, op, ...payload };
    },
    close() {},
  };

  const { tools } = createComputerUseTools({ platform: "win32", worker: fakeWorker });
  const registry = new ToolRegistry({ allowOsInput: false }).registerAll(tools);

  await assert.rejects(registry.execute("os.click", { x: 10, y: 20 }), PermissionError);
  await assert.rejects(registry.execute("os.snapshot", { app: "Notepad" }), PermissionError);

  registry.allowOsInput = true;
  await registry.execute("os.click", { x: 10, y: 20, clickCount: 2 });
  await registry.execute("os.key", { key: "Ctrl+L" });
  const wins = await registry.execute("os.windows", {});
  const snap = await registry.execute("os.snapshot", { app: "Notepad", query: "Text", disableDiffing: false });
  const filled = await registry.execute("os.fillRef", { ref: "@d1", text: "Hello" });
  const stale = await registry.execute("os.clickRef", { ref: "@d99" });
  const pasted = await registry.execute("os.paste", { text: "multiline\ntext" });
  const hovered = await registry.execute("os.hover", { ref: "@d1" });
  const dragged = await registry.execute("os.drag", { x1: 10, y1: 10, x2: 100, y2: 100 });
  const scrolled = await registry.execute("os.scroll", { x: 50, y: 50, dy: 240 });
  const framed = await registry.execute("os.setWindowFrame", { title: "Chrome", x: 0, y: 0, width: 1000, height: 800 });
  const launched = await registry.execute("os.launch", { app: "chrome" });
  const focused = await registry.execute("os.focus", { title: "Chrome", launchIfMissing: true });
  const omni = await registry.execute("os.omnibox", { query: "DIGII", app: "Chrome" });
  const batched = await registry.execute("os.batch", {
    steps: [{ op: "clickRef", ref: "@d1" }, { op: "clickRef", ref: "@d2" }],
  });

  assert.equal(wins.windows[0].title, "Chrome");
  assert.equal(snap.elements[0].ref, "@d1");
  assert.equal(filled.ok, true);
  assert.equal(stale.code, "STALE_REF");
  assert.equal(pasted.ok, true);
  assert.equal(hovered.ok, true);
  assert.equal(dragged.ok, true);
  assert.equal(scrolled.ok, true);
  assert.equal(framed.ok, true);
  assert.equal(launched.ok, true);
  assert.equal(focused.launchIfMissing, true);
  assert.equal(omni.query, "DIGII");
  assert.equal(batched.ok, true);
  assert.equal(batched.steps.length, 2);
  assert.equal(calls[1].op, "key");
  assert.deepEqual(calls[1].payload.modifiers, [0x11]);

  const linuxTools = createComputerUseTools({ platform: "linux", worker: fakeWorker }).tools;
  const linuxReg = new ToolRegistry({ allowOsInput: true }).registerAll(linuxTools);
  await assert.rejects(linuxReg.execute("os.type", { text: "hi" }), /only implemented for Windows/);
});
