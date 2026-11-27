import { EventEmitter } from "node:events";
import { StoppedError } from "./errors.js";

const TERMINAL = new Set(["done", "failed", "stopped"]);

const LEGAL = {
  idle: new Set(["running", "stopped"]),
  running: new Set(["paused", "done", "failed", "stopped"]),
  paused: new Set(["running", "stopped", "failed"]),
  done: new Set(),
  failed: new Set(),
  stopped: new Set(),
};

/**
 * Ownership state machine for one universal agent run:
 *   idle -> running <-> paused -> done | failed | stopped
 *
 * `checkpoint()` gates every step and every tool action so user pause/stop
 * transitions take effect deterministically without polling.
 */
export class AgentSession extends EventEmitter {
  #state = "idle";
  #waiters = new Set();
  #stopReason = null;
  #summary = null;
  #error = null;

  constructor({ maxSteps = 20, label = "agent" } = {}) {
    super();
    this.maxSteps = maxSteps;
    this.label = label;
  }

  get state() {
    return this.#state;
  }

  get stopReason() {
    return this.#stopReason;
  }

  get summary() {
    return this.#summary;
  }

  get error() {
    return this.#error;
  }

  get isTerminal() {
    return TERMINAL.has(this.#state);
  }

  get isPaused() {
    return this.#state === "paused";
  }

  #set(next) {
    if (next === this.#state) return;
    const allowed = LEGAL[this.#state];
    if (!allowed?.has(next)) {
      throw new Error(`Illegal session transition: ${this.#state} -> ${next}`);
    }
    const prev = this.#state;
    this.#state = next;
    this.emit("state", { prev, next, at: Date.now() });
  }

  start() {
    if (this.#state === "idle") this.#set("running");
    return this;
  }

  pause() {
    if (this.#state === "running") {
      this.#set("paused");
      this.#wake();
    }
    return this;
  }

  resume() {
    if (this.#state === "paused") {
      this.#set("running");
      this.#wake();
    }
    return this;
  }

  togglePause() {
    if (this.#state === "paused") return this.resume();
    if (this.#state === "running") return this.pause();
    return this;
  }

  finish(summary = null) {
    if (this.isTerminal) return this;
    this.#summary = summary;
    this.#set("done");
    this.#wake();
    return this;
  }

  fail(error) {
    if (this.isTerminal) return this;
    this.#error = error instanceof Error ? error : new Error(String(error));
    this.#set("failed");
    this.#wake();
    return this;
  }

  stop(reason = "stopped") {
    if (this.isTerminal) return this;
    this.#stopReason = reason;
    this.#set("stopped");
    this.#wake();
    return this;
  }

  /**
   * Resolve once the session is active, or throw StoppedError if stopped/failed.
   * Awaits state transitions via `#waiters` without timers or polling.
   */
  async checkpoint() {
    if (this.#state === "stopped") throw new StoppedError(this.#stopReason ?? "stopped");
    if (this.#state === "failed") throw new StoppedError("failed");
    if (this.#state === "paused") {
      await new Promise((resolve) => this.#waiters.add(resolve));
    }
    if (this.#state === "stopped") throw new StoppedError(this.#stopReason ?? "stopped");
    if (this.#state === "failed") throw new StoppedError("failed");
  }

  #wake() {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const resolve of waiters) resolve();
  }
}
