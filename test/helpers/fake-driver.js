/**
 * Fake CdpDriver double that tracks both CDP Input.* calls and Aside-style
 * DOM automation calls, plus perception primitives and overlay installs.
 */
export class FakeDriver {
  constructor() {
    this.targetId = "t1";
    this.sessionId = "s1";
    this.agentTargets = new Set(["t1"]);
    this.aiTabsGroup = new Set(["t1"]);
    this.url = "https://acme.test/signup";
    this.title = "Acme Cloud";
    this.submitted = false;
    this.calls = [];
    this.overlays = [];
    this.overlayStates = [];
    this.interceptFileChooser = false;
    this.screencasts = [];
    this.elements = [];
    this.#resetForm();
  }

  #resetForm() {
    this.elements = [
      {
        id: "e1",
        tag: "input",
        type: "text",
        role: null,
        name: "name",
        label: "Full name",
        text: "",
        value: "",
        placeholder: "Ada Lovelace",
        selector: "#name",
        href: null,
        alt: null,
        src: null,
        checked: null,
        disabled: false,
        readonly: false,
        options: null,
        rect: { x: 20, y: 200, width: 400, height: 40 },
      },
      {
        id: "e2",
        tag: "input",
        type: "email",
        role: null,
        name: "email",
        label: "Work email",
        text: "",
        value: "",
        placeholder: "you@company.com",
        selector: "#email",
        href: null,
        alt: null,
        src: null,
        checked: null,
        disabled: false,
        readonly: false,
        options: null,
        rect: { x: 20, y: 280, width: 400, height: 40 },
      },
      {
        id: "e3",
        tag: "select",
        type: null,
        role: null,
        name: "team",
        label: "Team size",
        text: "",
        value: "",
        placeholder: null,
        selector: "#team",
        href: null,
        alt: null,
        src: null,
        checked: null,
        disabled: false,
        readonly: false,
        options: [
          { value: "", text: "Choose a team size" },
          { value: "1-10", text: "1–10 people" },
          { value: "11-50", text: "11–50 people" },
        ],
        rect: { x: 20, y: 360, width: 200, height: 40 },
      },
      {
        id: "e4",
        tag: "input",
        type: "checkbox",
        role: null,
        name: "terms",
        label: "I agree to the Terms of Service and Privacy Policy.",
        text: "",
        value: "",
        placeholder: null,
        selector: "#terms",
        href: null,
        alt: null,
        src: null,
        checked: false,
        disabled: false,
        readonly: false,
        options: null,
        rect: { x: 20, y: 440, width: 16, height: 16 },
      },
      {
        id: "e5",
        tag: "button",
        type: "submit",
        role: null,
        name: null,
        label: "",
        text: "Create my account",
        value: "",
        placeholder: null,
        selector: "#submit",
        href: null,
        alt: null,
        src: null,
        checked: null,
        disabled: false,
        readonly: false,
        options: null,
        rect: { x: 20, y: 500, width: 400, height: 44 },
      },
    ];
  }

  async collectDomDescriptors() {
    return {
      url: this.url,
      title: this.title,
      viewport: { width: 1280, height: 900 },
      scroll: { x: 0, y: 0, height: 1200 },
      pageFacts: { devicePixelRatio: 1, origin: "https://acme.test", readyState: "complete" },
      selection: { text: "Create your workspace", url: this.url },
      elements: this.submitted ? [] : this.elements,
      text: this.submitted
        ? "Welcome aboard, Ada Lovelace! Your workspace is ready."
        : "Create your workspace. Start free.",
    };
  }

  async captureAxTree() {
    return {
      totalNodes: 12,
      nodes: [{ nodeId: "1", role: "RootWebArea", name: this.title }],
    };
  }

  async captureDomSnapshot() {
    return { ok: true, summary: { documentCount: 1, nodeCount: 25, layoutNodeCount: 20, stringTableSize: 40 } };
  }

  async screenshot({ format = "jpeg" } = {}) {
    return { ok: true, format, mimeType: `image/${format}`, data: "AAAA", bytes: 3 };
  }

  async observe({ includeAx = false, includeDomSnapshot = false, includeScreenshot = false, screenshotOptions } = {}) {
    const dom = await this.collectDomDescriptors();
    return {
      ...dom,
      ...(includeAx ? { axSummary: await this.captureAxTree() } : {}),
      ...(includeDomSnapshot ? { domSnapshot: (await this.captureDomSnapshot()).summary } : {}),
      ...(includeScreenshot ? { screenshot: await this.screenshot(screenshotOptions) } : {}),
    };
  }

  async startScreencast(onFrame) {
    this.screencasts.push("start");
    onFrame?.({ data: "FRAME", format: "jpeg" });
    return { ok: true, streaming: true };
  }

  async stopScreencast() {
    this.screencasts.push("stop");
    return { ok: true, streaming: false };
  }

  async setInterceptFileChooser(enabled) {
    this.interceptFileChooser = Boolean(enabled);
    return { ok: true, enabled: this.interceptFileChooser };
  }

  async waitForDownload() {
    return { ok: true, guid: "dl-1", filename: "report.pdf", receivedBytes: 128 };
  }

  ownsTarget(id = this.targetId) {
    return this.agentTargets.has(id);
  }

  ensureTabInAiTabsGroup(id = this.targetId) {
    this.agentTargets.add(id);
    this.aiTabsGroup.add(id);
    return { ok: true, groupName: "Agent Tabs", targetId: id, count: this.aiTabsGroup.size };
  }

  async clearAiTabsGroup(keep = []) {
    const keepSet = new Set(keep);
    let closedCount = 0;
    for (const id of [...this.aiTabsGroup]) {
      if (!keepSet.has(id)) {
        this.aiTabsGroup.delete(id);
        closedCount += 1;
      }
    }
    return { ok: true, closedCount };
  }

  async listTabs() {
    return [{ targetId: this.targetId, title: this.title, url: this.url, attached: true, agentOwned: true }];
  }

  async open(url) {
    this.url = url;
    this.submitted = false;
    this.#resetForm();
    return this;
  }

  async activateTab(targetId) {
    this.targetId = targetId;
    return { ok: true, targetId, url: this.url, navigated: true };
  }

  async closeTab(targetId) {
    return { ok: true, closed: targetId };
  }

  #applyClick(id, mode) {
    this.calls.push({ op: "click", mode, id });
    if (id === "e5") this.submitted = true;
    if (id === "e4") {
      const box = this.elements.find((el) => el.id === "e4");
      if (box) box.checked = !box.checked;
    }
    return { ok: true, clicked: id, mode };
  }

  #applyType(id, text, clear, mode) {
    this.calls.push({ op: "type", mode, id, text });
    const el = this.elements.find((e) => e.id === id);
    if (el) el.value = clear ? text : `${el.value}${text}`;
    return { ok: true, typed: text.length, elementId: id, mode };
  }

  async click(id) { return this.#applyClick(id, "cdp"); }
  async domClick(id) { return this.#applyClick(id, "dom-automation"); }
  async clickPoint(x, y, opts) {
    this.calls.push({ op: "clickPoint", x, y, ...opts });
    return { ok: true, x, y, button: opts?.button ?? "left" };
  }
  async type(id, text, opts = {}) { return this.#applyType(id, text, opts.clear !== false, "cdp"); }
  async domType(id, text, opts = {}) { return this.#applyType(id, text, opts.clear !== false, "dom-automation"); }
  async press(key) { this.calls.push({ op: "press", mode: "cdp", key }); return { ok: true, key, mode: "cdp" }; }
  async domPress(key) { this.calls.push({ op: "press", mode: "dom-automation", key }); return { ok: true, key, mode: "dom-automation" }; }
  async scroll(dx = 0, dy = 600) { this.calls.push({ op: "scroll", mode: "cdp", dx, dy }); return { ok: true, x: dx, y: dy, mode: "cdp" }; }
  async domScroll(dx = 0, dy = 600) { this.calls.push({ op: "scroll", mode: "dom-automation", dx, dy }); return { ok: true, x: dx, y: dy, mode: "dom-automation" }; }

  async selectOption(id, value) {
    this.calls.push({ op: "select", id, value });
    const el = this.elements.find((e) => e.id === id);
    if (el) el.value = value;
    return { ok: true, value, text: value };
  }

  async getText() {
    return (await this.collectDomDescriptors()).text;
  }

  async installOverlay(onControl, options) {
    this.overlays.push({ onControl, ...options });
    return { ok: true, ...options };
  }

  async setOverlayState(state, message) {
    this.overlayStates.push({ state, message });
    return { ok: true, state };
  }

  async removeOverlay() {
    return { ok: true };
  }

  async close() {}
}
