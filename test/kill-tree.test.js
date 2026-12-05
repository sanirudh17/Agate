import test from "node:test";
import assert from "node:assert/strict";
import { killTree } from "../src/core/kill-tree.js";

const fakeChild = (over = {}) => ({ pid: 4242, exitCode: null, signalCode: null, killed: 0, kill() { this.killed += 1; }, ...over });

test("killTree ends the whole tree on Windows with taskkill /T, and a plain kill elsewhere", () => {
  const calls = [];
  const spawnImpl = (cmd, args) => { calls.push([cmd, ...args]); return { on() {}, unref() {} }; };
  const win = fakeChild();
  killTree(win, { spawnImpl, platform: "win32" });
  assert.deepEqual(calls, [["taskkill", "/pid", "4242", "/T", "/F"]]);
  assert.equal(win.killed, 0);
  const lin = fakeChild();
  killTree(lin, { spawnImpl, platform: "linux" });
  assert.equal(lin.killed, 1);
  assert.equal(calls.length, 1);
});

test("killTree leaves an exited process alone and falls back to kill when taskkill cannot start", () => {
  const calls = [];
  killTree(fakeChild({ exitCode: 0 }), { spawnImpl: (...a) => { calls.push(a); return {}; }, platform: "win32" });
  assert.equal(calls.length, 0);
  const c = fakeChild();
  killTree(c, { spawnImpl: () => { throw new Error("no taskkill"); }, platform: "win32" });
  assert.equal(c.killed, 1);
  killTree(null);
});

test("Stop ends a running CLI-model turn (Codex) at once, and no retry starts after it", { skip: process.platform !== "win32" && "the fake CLI here is a .cmd" }, async () => {
  const { mkdtempSync, writeFileSync, readFileSync, existsSync } = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { CliAgentBrain } = await import("../src/brains/cli-agent.js");
  const dir = mkdtempSync(path.join(os.tmpdir(), "agate-cancel-"));
  writeFileSync(path.join(dir, "fakecli.cmd"), '@node "%~dp0hang.js" %*\r\n');
  writeFileSync(path.join(dir, "hang.js"), 'require("fs").writeFileSync(__dirname + "/pid.txt", String(process.pid)); process.stdin.resume(); setInterval(() => {}, 1000);');
  const brain = new CliAgentBrain({ providerId: "fake", command: path.join(dir, "fakecli.cmd"), cwd: dir, timeoutMs: 60000 });
  const t0 = Date.now();
  const p = brain.decide({ task: "t", step: 1, tools: "", perception: { url: "https://a.test", elements: [] }, history: [] });
  for (let i = 0; i < 100 && !existsSync(path.join(dir, "pid.txt")); i++) await new Promise((r) => setTimeout(r, 100));
  const pid = Number(readFileSync(path.join(dir, "pid.txt"), "utf8"));
  brain.cancelTurn();
  await assert.rejects(p, /cancelled by user/);
  assert.ok(Date.now() - t0 < 20000);
  let alive = true;
  for (let i = 0; i < 30 && alive; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try { process.kill(pid, 0); } catch { alive = false; }
  }
  assert.equal(alive, false, "the model's process was ended");
});

test("a desktop control that is not found is reported with what the app shows (e.g. Calculator in another mode)", async () => {
  const { readFileSync } = await import("node:fs");
  const ps = readFileSync(new URL("../src/os/win32-uia-worker.ps1", import.meta.url), "utf8");
  assert.ok(ps.includes("$visible = New-Object System.Collections.Generic.List[string]"));
  assert.match(ps, /It shows: \$\(\$visible -join ', '\) \(the app may be in another mode or view/);
  assert.match(ps, /\$visible\.Count -lt 15 -and -not \$e\.Cached\.IsOffscreen/);
});
