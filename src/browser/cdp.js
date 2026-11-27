/**
 * Dependency-free Chrome DevTools Protocol WebSocket client (Node 22+ WebSocket).
 * Supports browser-level commands, flattened target sessions (`sessionId`),
 * per-session event listeners, and event-driven `once()` promises.
 */
export class CdpConnection {
  #ws;
  #nextId = 1;
  #pending = new Map();
  #listeners = new Map();
  #closed = false;

  constructor(ws, { commandTimeoutMs = 30000 } = {}) {
    this.#ws = ws;
    this.commandTimeoutMs = commandTimeoutMs;

    ws.addEventListener("message", (event) => this.#onMessage(event.data));
    ws.addEventListener("close", () => this.#onClose());
    ws.addEventListener("error", () => this.#onClose());
  }

  static async connect(url, options = {}) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out connecting to ${url}`)), 15000);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        (event) => {
          clearTimeout(timer);
          reject(new Error(`WebSocket error connecting to ${url}: ${event?.message ?? "unknown"}`));
        },
        { once: true },
      );
    });
    return new CdpConnection(ws, options);
  }

  get closed() {
    return this.#closed;
  }

  #onMessage(raw) {
    let message;
    try {
      message = JSON.parse(typeof raw === "string" ? raw : raw.toString());
    } catch {
      return;
    }

    if (message.id !== undefined) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new Error(`${pending.method} failed: ${message.error.message} (code ${message.error.code})`),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (message.method) {
      const key = `${message.sessionId ?? "*"}:${message.method}`;
      const wildcard = `*:${message.method}`;
      for (const listener of [...(this.#listeners.get(key) ?? [])]) listener(message.params, message);
      for (const listener of [...(this.#listeners.get(wildcard) ?? [])]) listener(message.params, message);
      for (const listener of [...(this.#listeners.get("*:*") ?? [])]) listener(message.params, message);
    }
  }

  #onClose() {
    if (this.#closed) return;
    this.#closed = true;
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`CDP connection closed before ${pending.method} (id ${id}) completed`));
    }
    this.#pending.clear();
    this.emit("disconnected", {});
  }

  send(method, params = {}, sessionId) {
    if (this.#closed) return Promise.reject(new Error(`CDP connection is closed (${method})`));
    const id = this.#nextId++;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`${method} timed out after ${this.commandTimeoutMs}ms`));
      }, this.commandTimeoutMs);
      this.#pending.set(id, { resolve, reject, timer, method });
      try {
        this.#ws.send(JSON.stringify(message));
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  on(method, listener) {
    const key = method.includes(":") ? method : `*:${method}`;
    if (!this.#listeners.has(key)) this.#listeners.set(key, new Set());
    this.#listeners.get(key).add(listener);
    return () => this.#listeners.get(key)?.delete(listener);
  }

  /**
   * Wait event-driven for a matching CDP event without polling.
   * Accepts `once(method, timeoutMs)` or `once(method, predicate, timeoutMs)`.
   */
  once(method, predicateOrTimeout = () => true, maybeTimeoutMs = 15000) {
    const predicate = typeof predicateOrTimeout === "function" ? predicateOrTimeout : () => true;
    const timeoutMs =
      typeof predicateOrTimeout === "number" ? predicateOrTimeout : maybeTimeoutMs;

    return new Promise((resolve, reject) => {
      let off = () => {};
      let offDisconnect = () => {};
      const timer = setTimeout(() => {
        off();
        offDisconnect();
        reject(new Error(`Timed out waiting for CDP event ${method} after ${timeoutMs}ms`));
      }, timeoutMs);

      offDisconnect = this.on("disconnected", () => {
        clearTimeout(timer);
        off();
        offDisconnect();
        reject(new Error(`CDP connection closed while waiting for ${method}`));
      });

      off = this.on(method, (params, envelope) => {
        let matched = false;
        try {
          matched = Boolean(predicate(params, envelope));
        } catch {
          matched = false;
        }
        if (!matched) return;
        clearTimeout(timer);
        off();
        offDisconnect();
        resolve({ params, envelope });
      });
    });
  }

  emit(method, params) {
    for (const listener of [...(this.#listeners.get(`*:${method}`) ?? [])]) {
      listener(params);
    }
  }

  close() {
    try {
      this.#ws.close();
    } catch {
      /* ignore */
    }
    this.#onClose();
  }
}
