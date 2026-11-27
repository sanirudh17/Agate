/** Minimal WebSocket test double for CdpConnection tests. */
export class FakeSocket {
  #listeners = new Map();

  constructor({ onSend } = {}) {
    this.sent = [];
    this.onSend = onSend ?? (() => {});
    this.closed = false;
  }

  addEventListener(type, fn) {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type).add(fn);
  }

  dispatch(type, event = {}) {
    for (const fn of [...(this.#listeners.get(type) ?? [])]) fn(event);
  }

  send(raw) {
    const message = JSON.parse(raw);
    this.sent.push(message);
    this.onSend(message, this);
  }

  reply(id, result, error) {
    const payload = error ? { id, error } : { id, result };
    this.dispatch("message", { data: JSON.stringify(payload) });
  }

  event(method, params = {}, sessionId) {
    const payload = { method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.dispatch("message", { data: JSON.stringify(payload) });
  }

  close() {
    this.closed = true;
    this.dispatch("close", {});
  }
}
