import test from "node:test";
import assert from "node:assert/strict";
import { CdpConnection } from "../src/browser/cdp.js";
import { FakeSocket } from "./helpers/fake-socket.js";

test("CDP commands carry flat sessionId and reject on protocol errors", async () => {
  const socket = new FakeSocket({
    onSend(msg, sock) {
      queueMicrotask(() => {
        if (msg.method === "Fail.cmd") {
          sock.reply(msg.id, null, { code: -32001, message: "bad session" });
        } else {
          sock.reply(msg.id, { ok: true, sessionId: msg.sessionId ?? null });
        }
      });
    },
  });

  const cdp = new CdpConnection(socket, { commandTimeoutMs: 500 });
  const res = await cdp.send("Page.enable", {}, "S1");
  assert.deepEqual(res, { ok: true, sessionId: "S1" });
  await assert.rejects(cdp.send("Fail.cmd", {}, "S1"), /bad session \(code -32001\)/);
  cdp.close();
});

test("CDP once() awaits matching per-session events without polling and rejects on timeout", async () => {
  const socket = new FakeSocket();
  const cdp = new CdpConnection(socket, { commandTimeoutMs: 500 });

  const waiting = cdp.once("S2:Page.loadEventFired", (p) => p.timestamp > 5, 500);
  socket.event("Page.loadEventFired", { timestamp: 2 }, "S2");
  socket.event("Page.loadEventFired", { timestamp: 9 }, "S2");

  const { params } = await waiting;
  assert.equal(params.timestamp, 9);

  await assert.rejects(cdp.once("S2:Never.fires", 25), /Timed out waiting/);
  cdp.close();
});

test("closing socket rejects pending commands immediately", async () => {
  const socket = new FakeSocket();
  const cdp = new CdpConnection(socket, { commandTimeoutMs: 5000 });
  const pending = cdp.send("Runtime.evaluate", { expression: "1" });
  socket.close();
  await assert.rejects(pending, /closed before Runtime\.evaluate/);
});
