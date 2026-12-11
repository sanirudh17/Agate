/**
 * Unified Single-Agent Side Panel Controller.
 * - Minimal top bar with Pen-on-Paper New Chat icon & Settings gear
 * - T3-Code-style two-pane Provider & Model Picker (OpenCode, Antigravity ACP, Claude Code, Codex, Pi, Grok)
 * - GOAT-style tactile Reasoning Effort Slider popover (Low / Medium / High / XHigh)
 * - Single in-place morphing composer bar (Send transforms into Stop, inline Pause)
 * - Persistent file & image uploads injected into agent context
 * - Expandable trace rows showing full thought, tool args, and results
 */
(() => {
  const hasChrome = typeof chrome !== "undefined" && Boolean(chrome.runtime?.connect);

  // While the user types here, the page itself is not focused, yet they are watching it. Tell the
  // background so the page keeps showing Agate's cursor and glow while this window is in front.
  if (hasChrome) {
    const reportFocus = () => {
      const focused = document.hasFocus();
      chrome.windows?.getCurrent?.((w) => {
        if (chrome.runtime.lastError || !w) return;
        chrome.runtime.sendMessage({ type: "SIDEPANEL_FOCUS", windowId: w.id, focused }, () => void chrome.runtime.lastError);
      });
    };
    window.addEventListener("focus", reportFocus);
    window.addEventListener("blur", reportFocus);
    document.addEventListener("visibilitychange", reportFocus);
    reportFocus();
  }

  const DEFAULT_EFFORT_LEVELS = [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
    { id: "xhigh", label: "XHigh" },
  ];
  const EFFORT_RANK_ORDER = ["off", "none", "minimal", "low", "medium", "high", "xhigh", "max", "default"];

  const FALLBACK_PROVIDERS = [
    {
      id: "opencode",
      name: "OpenCode",
      protocol: "acp",
      installed: true,
      defaultModel: "opencode/deepseek-v4.1-flash-free",
      models: [
        { id: "opencode/deepseek-v4.1-flash-free", label: "deepseek-v4.1-flash-free", badge: "Free" },
        { id: "opencode/flint-40b-free", label: "flint-40b-free", badge: "Free" },
      ],
      installHint: "npm i -g opencode-ai",
    },
    {
      id: "antigravity",
      name: "Antigravity",
      protocol: "acp",
      installed: false,
      defaultModel: "gemini-4-hydrogen",
      models: [
        { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", badge: "Fast" },
        { id: "gemini-4-neon", label: "Gemini 4 Neon", badge: "ACP" },
        { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", badge: "ACP" },
      ],
      installHint: "Install Antigravity CLI (agy)",
    },
    {
      id: "claude",
      name: "Claude Code",
      protocol: "cli",
      installed: false,
      defaultModel: "sonnet",
      models: [
        { id: "sonnet", label: "Claude Sonnet", badge: "Balanced" },
        { id: "opus", label: "Claude Opus", badge: "Deep" },
        { id: "haiku", label: "Claude Haiku", badge: "Fast" },
      ],
      installHint: "npm i -g @anthropic-ai/claude-code",
    },
    {
      id: "codex",
      name: "Codex",
      protocol: "cli",
      installed: false,
      defaultModel: "gpt-6.2-sol",
      models: [
        { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", badge: "Default" },
        { id: "gpt-6.2-astra", label: "GPT-6.2 Astra", badge: "Coding" },
        { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", badge: "Stable" },
        { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", badge: "Reasoning" },
        { id: "gpt-6-sol", label: "GPT-6 Sol", badge: "GPT-6" },
        { id: "gpt-6-luna", label: "GPT-6 Luna", badge: "Fast" },
        { id: "gpt-6-astra", label: "GPT-6 Astra", badge: "GPT-6" },
      ],
      installHint: "npm i -g @openai/codex",
    },
    {
      id: "pi",
      name: "Pi Agent",
      protocol: "cli",
      installed: false,
      defaultModel: "default",
      models: [{ id: "default", label: "Pi Default", badge: "CLI" }],
      installHint: "npm i -g @mariozechner/pi-coding-agent",
    },
    {
      id: "grok",
      name: "Grok CLI",
      protocol: "cli",
      installed: false,
      defaultModel: "grok-4",
      models: [{ id: "grok-4", label: "Grok 4", badge: "CLI" }],
      installHint: "npm i -g @vibe-kit/grok-cli",
    },
  ];

  const PROVIDER_GLYPHS = {
    opencode: '<img class="agent-icon is-ink" src="icons/agents/opencode.svg" alt="" width="14" height="14" />',
    antigravity: '<img class="agent-icon" src="icons/agents/antigravity.svg" alt="" width="14" height="14" />',
    claude: '<img class="agent-icon" src="icons/agents/claude.svg" alt="" width="14" height="14" />',
    codex: '<img class="agent-icon is-ink" src="icons/agents/codex.svg" alt="" width="14" height="14" />',
    pi: '<img class="agent-icon is-ink" src="icons/agents/pi.svg" alt="" width="14" height="14" />',
    grok: '<img class="agent-icon is-ink" src="icons/agents/grok.svg" alt="" width="14" height="14" />',
  };

  const els = {
    historyTrigger: document.getElementById("historyTrigger"),
    historyView: document.getElementById("historyView"),
    closeHistoryBtn: document.getElementById("closeHistoryBtn"),
    clearHistoryBtn: document.getElementById("clearHistoryBtn"),
    historyList: document.getElementById("historyList"),
    historyEmpty: document.getElementById("historyEmpty"),
    thread: document.getElementById("thread"),
    emptyState: document.getElementById("emptyState"),
    emptyTabHint: document.getElementById("emptyTabHint"),
    attachTray: document.getElementById("attachTray"),
    queueTray: document.getElementById("queueTray"),
    highlightBtn: document.getElementById("highlightBtn"),
    attachBtn: document.getElementById("attachBtn"),
    fileInput: document.getElementById("fileInput"),
    composerForm: document.getElementById("composerForm"),
    composerPill: document.getElementById("composerPill"),
    promptInput: document.getElementById("promptInput"),
    workingSurface: document.getElementById("workingSurface"),
    liveDot: document.getElementById("liveDot"),
    liveStatus: document.getElementById("liveStatus"),
    liveElapsed: document.getElementById("liveElapsed"),
    pauseBtn: document.getElementById("pauseBtn"),
    stopBtn: document.getElementById("stopBtn"),
    sendBtn: document.getElementById("sendBtn"),
    clearBtn: document.getElementById("clearBtn"),
    modelTrigger: document.getElementById("modelTrigger"),
    providerGlyph: document.getElementById("providerGlyph"),
    engineLabel: document.getElementById("engineLabel"),
    reasoningTrigger: document.getElementById("reasoningTrigger"),
    reasoningLabel: document.getElementById("reasoningLabel"),
    reasoningPopover: document.getElementById("reasoningPopover"),
    reasoningLevelTitle: document.getElementById("reasoningLevelTitle"),
    reasoningModelLink: document.getElementById("reasoningModelLink"),
    reasoningModelName: document.getElementById("reasoningModelName"),
    reasoningSlider: document.getElementById("reasoningSlider"),
    sliderFill: document.getElementById("sliderFill"),
    sliderDetents: document.getElementById("sliderDetents"),
    sliderThumb: document.getElementById("sliderThumb"),
    detentButtons: [...document.querySelectorAll("#sliderDetents .detent-dot")],
    modelPopover: document.getElementById("modelPopover"),
    refreshProvidersBtn: document.getElementById("refreshProvidersBtn"),
    providerStrip: document.getElementById("providerStrip"),
    modelSearchInput: document.getElementById("modelSearchInput"),
    modelList: document.getElementById("modelList"),
    popoverFoot: document.getElementById("popoverFoot"),
    settingsTrigger: document.getElementById("settingsTrigger"),
    settingsView: document.getElementById("settingsView"),
    settingsTabsNav: document.getElementById("settingsTabs"),
    settingsTabs: [...document.querySelectorAll("#settingsTabs .settings-tab")],
    settingsPanes: [...document.querySelectorAll("[data-settings-pane]")],
    closeSettingsBtn: document.getElementById("closeSettingsBtn"),
    savedPill: document.getElementById("savedPill"),
    bridgeStatusTag: document.getElementById("bridgeStatusTag"),
    bridgeUrlInput: document.getElementById("bridgeUrlInput"),
    bridgeHint: document.getElementById("bridgeHint"),
    checkBridgeBtn: document.getElementById("checkBridgeBtn"),
    settingsProviderList: document.getElementById("settingsProviderList"),
    themeButtons: [...document.querySelectorAll("#themeSegment .seg-btn")],
    transportSegment: document.getElementById("transportSegment"),
    transportButtons: [...document.querySelectorAll("#transportSegment .seg-btn")],
    transportHint: document.getElementById("transportHint"),
    visualToggle: document.getElementById("visualToggle"),
    highlightToggle: document.getElementById("highlightToggle"),
    stepMinusBtn: document.getElementById("stepMinusBtn"),
    stepPlusBtn: document.getElementById("stepPlusBtn"),
    maxStepsVal: document.getElementById("maxStepsVal"),
    daemonToggle: document.getElementById("daemonToggle"),
    daemonFields: document.getElementById("daemonFields"),
    daemonUrlInput: document.getElementById("daemonUrlInput"),
    daemonTokenInput: document.getElementById("daemonTokenInput"),
  };

  const state = {
    bridgeUrl: "http://127.0.0.1:49200",
    bridgeOnline: null,
    providers: FALLBACK_PROVIDERS,
    providersLoaded: false,
    provider: "opencode",
    model: "opencode/deepseek-v4.1-flash-free",
    effort: "low",
    effortLevels: DEFAULT_EFFORT_LEVELS.map((e) => ({ ...e })),
    effortSupported: true,
    modelEffortsCache: {},
    pickerProvider: "opencode",
    customModels: {},
    attachments: [],
    queuedTasks: [],
    theme: "dark",
    transport: "fast-dom",
    showVisuals: true,
    autoHighlight: false,
    highlightsActive: false,
    maxSteps: 0,
    running: false,
    paused: false,
    port: null,
    keepaliveTimer: null,
    tabTitle: "Current tab",
    tabUrl: "",
    activeTurn: null,
    activeRunRecord: null,
    chatHistory: [],
    stopSafetyTimer: null,
    elapsedTimer: null,
    runStartMs: 0,
    saveTimer: null,
  };

  const ICONS = {
    tab: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18"/></svg>',
    observe: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.5"/></svg>',
    think: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 1.5"/></svg>',
    act: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4l13 7.5-5.8 1.9L9.8 19.5 5 4z"/></svg>',
    warn: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/></svg>',
    chevronDown: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
    chevronRight: '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
    copy: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="10" y="10" width="11" height="11" rx="2"/><path d="M6.5 16H5.5a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2H14a2 2 0 0 1 2 2v1"/></svg>',
    check: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>',
    send: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M6 11l6-6 6 6"/></svg>',
    stop: '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="3.2"/></svg>',
    pause: '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><rect x="5.5" y="4.5" width="4.5" height="15" rx="1.6"/><rect x="14" y="4.5" width="4.5" height="15" rx="1.6"/></svg>',
    play: '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><path d="M7.5 5.2C7.5 4.4 8.4 3.9 9.1 4.3L19.1 10.6C19.8 11.0 19.8 12.0 19.1 12.4L9.1 18.7C8.4 19.1 7.5 18.6 7.5 17.8V5.2Z"/></svg>',
    file: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>',
  };

  function formatTime(date = new Date()) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function flashSaved() {
    if (!els.savedPill) return;
    els.savedPill.classList.add("visible");
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => els.savedPill.classList.remove("visible"), 1400);
  }

  function shortModelName(model) {
    const clean = String(model || "deepseek-v4.1-flash-free");
    const providerInfo = state.providers.find((p) => p.id === state.provider);
    const match = providerInfo?.models?.find((m) => m.id === clean);
    if (match?.label) return match.label;
    return clean.includes("/") ? clean.split("/").slice(1).join("/") : clean;
  }

  function updateEngineLabel() {
    const label = shortModelName(state.model);
    els.providerGlyph.innerHTML = PROVIDER_GLYPHS[state.provider] || PROVIDER_GLYPHS.opencode;
    els.engineLabel.textContent = label;
    els.reasoningModelName.textContent = label;
  }

  function resolveClosestEffort(effortId, levels) {
    if (!Array.isArray(levels) || !levels.length) return null;
    const req = String(effortId || "").trim().toLowerCase();
    const exact = levels.find((e) => e.id.toLowerCase() === req);
    if (exact) return exact;
    const rankOf = (v) => {
      const idx = EFFORT_RANK_ORDER.indexOf(String(v || "").toLowerCase());
      return idx >= 0 ? idx : 3;
    };
    const targetRank = rankOf(req || "low");
    let best = levels[0];
    let bestDist = Infinity;
    for (const lvl of levels) {
      const dist = Math.abs(rankOf(lvl.id) - targetRank);
      if (dist < bestDist) {
        bestDist = dist;
        best = lvl;
      }
    }
    return best;
  }

  function renderEffortDetents() {
    if (!els.sliderDetents) return;
    const levels = state.effortLevels;
    els.sliderDetents.innerHTML = "";
    els.detentButtons = levels.map((lvl, idx) => {
      const btn = document.createElement("button");
      btn.className = "detent-dot";
      btn.type = "button";
      btn.dataset.effortIdx = String(idx);
      btn.setAttribute("aria-label", lvl.label);
      btn.title = lvl.label;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const next = state.effortLevels[idx]?.id;
        if (next) {
          applyEffort(next);
          void persistSettings();
        }
      });
      els.sliderDetents.appendChild(btn);
      return btn;
    });
    els.reasoningSlider.setAttribute("aria-valuemax", String(Math.max(0, levels.length - 1)));
  }

  function setEffortLevels(rawLevels, preferredEffort = state.effort) {
    const clean = (Array.isArray(rawLevels) ? rawLevels : [])
      .map((item) => {
        const id = String(typeof item === "string" ? item : item?.id ?? item?.value ?? "").trim();
        const label = String(typeof item === "object" ? item?.label || item?.name || "" : "").trim() || (id ? id.charAt(0).toUpperCase() + id.slice(1) : "");
        return id ? { id, label } : null;
      })
      .filter(Boolean);

    if (clean.length <= 1) {
      state.effortLevels = clean;
      state.effortSupported = false;
      const only = clean[0];
      state.effort = only?.id || "";
      els.reasoningLabel.textContent = only?.label || "Default";
      els.reasoningLevelTitle.textContent = only?.label || "Default";
      els.reasoningTrigger.dataset.unsupported = "true";
      els.reasoningTrigger.title = "This model uses fixed reasoning";
      if (!els.reasoningPopover.hidden) {
        els.reasoningPopover.hidden = true;
        els.reasoningTrigger.setAttribute("aria-expanded", "false");
      }
      renderEffortDetents();
      return;
    }

    state.effortLevels = clean;
    state.effortSupported = true;
    delete els.reasoningTrigger.dataset.unsupported;
    els.reasoningTrigger.title = "Adjust reasoning effort";
    renderEffortDetents();
    const chosen = resolveClosestEffort(preferredEffort, clean) || clean[0];
    const changed = chosen.id !== state.effort;
    applyEffort(chosen.id);
    if (changed) void persistSettings();
  }

  function inferInstantModelEfforts(providerId, modelId) {
    const key = `${providerId}:${modelId}`;
    if (Array.isArray(state.modelEffortsCache[key])) return state.modelEffortsCache[key];
    const p = String(providerId || "").toLowerCase();
    const m = String(modelId || "").toLowerCase();
    if (/hy4-flash/i.test(m)) {
      return [
        { id: "none", label: "None" },
        { id: "high", label: "High" },
      ];
    }
    if (/deepseek-v4\.1-flash-free|beam-free/i.test(m)) {
      return [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "XHigh" },
        { id: "max", label: "Max" },
      ];
    }
    if (/tidepool|deepseek-v4\.1-flash/i.test(m)) {
      return [
        { id: "minimal", label: "Minimal" },
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "XHigh" },
        { id: "max", label: "Max" },
      ];
    }
    if (p === "claude") {
      if (/haiku/.test(m)) return [];
      return [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "max", label: "Max" },
      ];
    }
    if (p === "grok" && /mini/.test(m)) {
      return [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ];
    }
    return null;
  }

  function requestModelEfforts(providerId = state.provider, modelId = state.model) {
    if (!providerId || !modelId) return;
    // Apply cached or known per-model stops immediately (0ms UI update), then refresh live from ACP /model/config!
    const instant = inferInstantModelEfforts(providerId, modelId);
    if (instant !== null && providerId === state.provider && modelId === state.model) {
      setEffortLevels(instant, state.effort);
    }
    const base = String(state.bridgeUrl || "http://127.0.0.1:49200").replace(/\/+$/, "");
    fetch(`${base}/model/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: providerId, model: modelId, effort: state.effort }),
      signal: AbortSignal.timeout(10000),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d?.ok || !Array.isArray(d.efforts)) return;
        state.modelEffortsCache[`${providerId}:${modelId}`] = d.efforts;
        if (d.provider === state.provider && d.model === state.model) {
          setEffortLevels(d.efforts, state.effort || d.currentEffort);
        }
      })
      .catch(() => {
        if (hasChrome) {
          postToWorker({
            type: "GET_MODEL_EFFORTS",
            bridgeUrl: state.bridgeUrl,
            provider: providerId,
            model: modelId,
            effort: state.effort,
          });
        }
      });
  }

  // The model can also be chosen from outside the panel (settings.model): follow it live.
  if (hasChrome && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      const prov = changes.provider?.newValue;
      const mod = changes.model?.newValue;
      const eff = changes.effort?.newValue;
      if ((!prov || prov === state.provider) && (!mod || mod === state.model) && (!eff || eff === state.effort)) return;
      if (prov) { state.provider = prov; state.pickerProvider = prov; }
      if (mod) state.model = mod;
      if (eff) state.effort = eff;
      updateEngineLabel();
      requestModelEfforts(state.provider, state.model);
    });
  }

  function applyEffort(effortId) {
    const levels = state.effortLevels;
    if (!levels.length) {
      els.reasoningLabel.textContent = "Default";
      els.reasoningLevelTitle.textContent = "Default";
      return;
    }
    const chosen = resolveClosestEffort(effortId, levels) || levels[0];
    const idx = Math.max(0, levels.findIndex((e) => e.id === chosen.id));
    const level = levels[idx];
    state.effort = level.id;
    els.reasoningLabel.textContent = level.label;
    els.reasoningLevelTitle.textContent = level.label;
    els.reasoningSlider.setAttribute("aria-valuenow", String(idx));
    els.reasoningSlider.setAttribute("aria-valuemax", String(Math.max(0, levels.length - 1)));
    els.reasoningSlider.setAttribute("aria-valuetext", level.label);

    const denom = Math.max(1, levels.length - 1);
    const frac = idx / denom;
    const trackW = els.reasoningSlider.clientWidth || 196;
    const thumbSize = 30;
    const pad = 2;
    const travel = Math.max(0, trackW - thumbSize - pad * 2);
    const thumbLeft = Math.round(pad + frac * travel);
    els.sliderThumb.style.left = `${thumbLeft}px`;
    els.sliderFill.style.width = `${thumbLeft + thumbSize + 2}px`;

    els.detentButtons.forEach((btn, i) => {
      btn.classList.toggle("passed", i <= idx);
    });
  }

  function updateBridgeStatus() {
    els.bridgeStatusTag.classList.remove("connected", "offline");
    if (state.bridgeOnline === true) {
      els.bridgeStatusTag.classList.add("connected");
      const count = state.providers.filter((p) => p.installed).length;
      els.bridgeStatusTag.textContent = `Connected · ${count} agent${count === 1 ? "" : "s"}`;
    } else if (state.bridgeOnline === false) {
      els.bridgeStatusTag.classList.add("offline");
      els.bridgeStatusTag.textContent = "Bridge offline";
    } else {
      els.bridgeStatusTag.textContent = "Checking…";
    }
  }

  function applyTheme(theme) {
    const next = theme === "light" ? "light" : "dark";
    const changed = document.documentElement.dataset.theme !== next;
    state.theme = next;
    if (changed) {
      document.documentElement.classList.add("ua-theme-switching");
      document.documentElement.dataset.theme = next;
      void document.documentElement.offsetHeight;
      requestAnimationFrame(() => {
        document.documentElement.classList.remove("ua-theme-switching");
      });
    } else {
      document.documentElement.dataset.theme = next;
    }
    for (const btn of els.themeButtons) {
      const active = btn.dataset.themeValue === state.theme;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
    }
  }

  function selectSettingsTab(tabId) {
    let activeIdx = 0;
    els.settingsTabs.forEach((btn, i) => {
      const active = btn.dataset.settingsTab === tabId;
      if (active) activeIdx = Number(btn.dataset.tabIdx ?? i);
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    });
    if (els.settingsTabsNav) {
      els.settingsTabsNav.style.setProperty("--tab-idx", String(activeIdx));
    }
    for (const pane of els.settingsPanes) {
      pane.hidden = pane.dataset.settingsPane !== tabId;
    }
  }

  function applyTransport(transport) {
    state.transport = transport === "cdp" ? "cdp" : "fast-dom";
    const segIdx = state.transport === "cdp" ? 1 : 0;
    if (els.transportSegment) {
      els.transportSegment.style.setProperty("--seg-idx", String(segIdx));
    }
    for (const btn of els.transportButtons) {
      const active = btn.dataset.transportValue === state.transport;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", String(active));
    }
    els.transportHint.textContent =
      state.transport === "cdp"
        ? "Uses chrome.debugger Input.* for strict mouse & keyboard events"
        : "Instant DOM execution with zero debugger banner";
  }

  async function persistHistory() {
    if (!hasChrome || !chrome.storage?.local) return;
    await chrome.storage.local.set({ chatHistory: state.chatHistory.slice(0, 40) }).catch(() => {});
  }

  function formatRelativeTime(ts) {
    const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diff < 60) return "just now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return new Date(ts).toLocaleDateString([], { month: "short", day: "numeric" });
  }

  function renderHistoryList() {
    if (!els.historyList || !els.historyEmpty) return;
    els.historyList.innerHTML = "";
    const items = state.chatHistory || [];
    els.historyEmpty.hidden = items.length > 0;
    for (const entry of items) {
      const row = document.createElement("div");
      row.className = "history-item";
      row.setAttribute("role", "button");
      row.setAttribute("tabindex", "0");

      const main = document.createElement("div");
      main.className = "history-item-main";
      const promptEl = document.createElement("div");
      promptEl.className = "history-item-prompt";
      promptEl.textContent = entry.prompt || "Untitled run";

      const meta = document.createElement("div");
      meta.className = "history-item-meta";
      const st = document.createElement("span");
      st.className = `history-item-status ${entry.status || "done"}`;
      st.textContent = entry.status === "error" ? "Failed" : entry.status === "stopped" ? "Stopped" : "Done";
      const sep1 = document.createElement("span");
      sep1.textContent = "·";
      const tabSpan = document.createElement("span");
      tabSpan.textContent = (entry.tabTitle || "Tab").slice(0, 22);
      const sep2 = document.createElement("span");
      sep2.textContent = "·";
      const timeSpan = document.createElement("span");
      timeSpan.textContent = formatRelativeTime(entry.timestamp || Date.now());
      meta.append(st, sep1, tabSpan, sep2, timeSpan);
      main.append(promptEl, meta);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "history-item-del";
      delBtn.title = "Remove from history";
      delBtn.setAttribute("aria-label", "Remove from history");
      delBtn.textContent = "×";
      delBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.chatHistory = state.chatHistory.filter((h) => h.id !== entry.id);
        renderHistoryList();
        void persistHistory();
      });

      const openEntry = () => {
        els.thread.innerHTML = "";
        state.activeTurn = null;
        if (els.emptyState) els.emptyState.hidden = true;
        const savedTab = state.tabTitle;
        state.tabTitle = entry.tabTitle || savedTab;
        appendUserTurn(entry.prompt || "", []);
        beginAgentTurn();
        for (const t of entry.traces || []) {
          appendTraceRow(t.kind, t.label, t.metaText, t.status, t.detailText);
        }
        finalizeAgentTurn(entry.summary || "Done.", {
          isError: entry.status === "error" || entry.status === "stopped",
          totalMs: entry.totalMs ?? 0,
          skipHistorySave: true,
        });
        state.tabTitle = savedTab;
        els.historyView.hidden = true;
      };
      row.addEventListener("click", openEntry);
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openEntry(); }
      });

      row.append(main, delBtn);
      els.historyList.appendChild(row);
    }
  }

  async function persistSettings() {
    state.bridgeUrl = (els.bridgeUrlInput.value || "http://127.0.0.1:49200").trim() || "http://127.0.0.1:49200";
    updateEngineLabel();
    updateBridgeStatus();
    const payload = {
      bridgeUrl: state.bridgeUrl,
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      customModels: state.customModels,
      theme: state.theme,
      transport: state.transport,
      showVisuals: els.visualToggle.checked,
      autoHighlight: els.highlightToggle.checked,
      maxSteps: state.maxSteps,
      daemonUrl: els.daemonToggle.checked ? els.daemonUrlInput.value.trim() : "",
      daemonToken: els.daemonToggle.checked ? els.daemonTokenInput.value.trim() : "",
    };
    state.showVisuals = payload.showVisuals;
    state.autoHighlight = payload.autoHighlight;
    if (hasChrome && chrome.storage?.local) {
      await chrome.storage.local.set(payload);
    }
    flashSaved();
  }

  /* ---------------------------------------------------------------- */
  /* T3-Code-Style Two-Pane Provider & Model Picker                   */
  /* ---------------------------------------------------------------- */

  function closePopovers() {
    els.modelPopover.hidden = true;
    els.modelTrigger.setAttribute("aria-expanded", "false");
    els.reasoningPopover.hidden = true;
    els.reasoningTrigger.setAttribute("aria-expanded", "false");
  }

  function renderSettingsProviders() {
    if (!els.settingsProviderList) return;
    els.settingsProviderList.innerHTML = "";
    for (const p of state.providers) {
      const row = document.createElement("div");
      row.className = "detected-row";
      const left = document.createElement("span");
      left.className = "detected-name";
      const glyph = document.createElement("span");
      glyph.className = "provider-glyph";
      glyph.innerHTML = PROVIDER_GLYPHS[p.id] || PROVIDER_GLYPHS.opencode;
      const label = document.createElement("span");
      label.textContent = p.name;
      left.append(glyph, label);

      const meta = document.createElement("span");
      meta.className = "detected-meta";
      meta.textContent = !state.providersLoaded
        ? "checking…"
        : p.installed
          ? `${p.protocol.toUpperCase()} · ${p.models?.length || 0} models`
          : "not installed";
      row.append(left, meta);
      els.settingsProviderList.appendChild(row);
    }
  }

  function renderProviderPicker() {
    els.providerStrip.innerHTML = "";
    const pickerName = (state.providers.find((x) => x.id === state.pickerProvider) || state.providers[0])?.name;
    if (pickerName) els.modelSearchInput.placeholder = `Search ${pickerName} models or paste an ID…`;
    for (const p of state.providers) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isUninstalled = state.providersLoaded && !p.installed;
      btn.className = `provider-row-btn${p.id === state.pickerProvider ? " active" : ""}${isUninstalled ? " uninstalled" : ""}`;
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(p.id === state.pickerProvider));

      // Icon only: the logo is enough, and the model list gets the width. The name is in the tooltip,
      // the search placeholder and the footer.
      const glyph = document.createElement("span");
      glyph.className = "provider-glyph";
      glyph.innerHTML = PROVIDER_GLYPHS[p.id] || PROVIDER_GLYPHS.opencode;
      btn.append(glyph);
      const tip = isUninstalled ? `${p.name} (not installed)` : p.name;
      btn.title = tip;
      btn.setAttribute("aria-label", tip);

      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.pickerProvider = p.id;
        renderProviderPicker();
        els.modelSearchInput.focus();
      });
      els.providerStrip.appendChild(btn);
    }
    renderModelList();
  }

  function renderModelList() {
    const provider = state.providers.find((p) => p.id === state.pickerProvider) || state.providers[0];
    if (!provider) return;

    const query = els.modelSearchInput.value.trim().toLowerCase();
    const custom = (state.customModels[provider.id] || []).map((id) => ({ id, label: id, badge: "Custom" }));
    const allModels = [...custom, ...(provider.models || [])];
    const seen = new Set();
    const unique = allModels.filter((m) => {
      if (!m?.id || seen.has(m.id)) return false;
      seen.add(m.id);
      return true;
    });

    const filtered = query
      ? unique.filter((m) => `${m.id} ${m.label} ${m.badge || ""}`.toLowerCase().includes(query))
      : unique;

    els.modelList.innerHTML = "";

    const selectModel = (modelId) => {
      state.provider = provider.id;
      state.model = modelId;
      closePopovers();
      void persistSettings();
      requestModelEfforts(provider.id, modelId);
    };

    // "Cloudflare Workers AI / Gemma 4" -> a "Cloudflare Workers AI" group header + "Gemma 4", so
    // names aren't all cut off at the same repeated prefix.
    const splitLabel = (label) => {
      const i = label.lastIndexOf(" / ");
      return i > 0 ? [label.slice(0, i), label.slice(i + 3)] : ["", label];
    };
    let lastGroup = null;
    for (const m of filtered.slice(0, 80)) {
      const [group, shortName] = splitLabel(String(m.label || m.id));
      if (group && group !== lastGroup) {
        const head = document.createElement("div");
        head.className = "model-group-head";
        head.textContent = group;
        els.modelList.appendChild(head);
      }
      lastGroup = group;
      const btn = document.createElement("button");
      btn.type = "button";
      const isSelected = state.provider === provider.id && state.model === m.id;
      btn.className = `model-option${isSelected ? " selected" : ""}`;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(isSelected));

      const name = document.createElement("span");
      name.className = "model-option-name";
      name.textContent = shortName;
      btn.title = m.label && m.label !== m.id ? `${m.label}
${m.id}` : m.id;
      btn.append(name);
      // The provider's protocol is the same on every row: only show a badge that tells something.
      const badgeText = isSelected ? "Active" : m.badge && m.badge.toLowerCase() !== String(provider.protocol).toLowerCase() ? m.badge : "";
      if (badgeText) {
        const badge = document.createElement("span");
        badge.className = "model-badge";
        badge.textContent = badgeText;
        btn.append(badge);
      }
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        selectModel(m.id);
      });
      els.modelList.appendChild(btn);
    }

    if (query && !unique.some((m) => m.id.toLowerCase() === query)) {
      const customBtn = document.createElement("button");
      customBtn.type = "button";
      customBtn.className = "model-option";
      const name = document.createElement("span");
      name.className = "model-option-name";
      name.textContent = `Use "${els.modelSearchInput.value.trim()}"`;
      const badge = document.createElement("span");
      badge.className = "model-badge";
      badge.textContent = "Custom";
      customBtn.append(name, badge);
      customBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const raw = els.modelSearchInput.value.trim();
        state.customModels[provider.id] = [raw, ...(state.customModels[provider.id] || []).filter((x) => x !== raw)].slice(0, 8);
        selectModel(raw);
      });
      els.modelList.appendChild(customBtn);
    }

    els.popoverFoot.textContent = !state.providersLoaded
      ? "Checking installed providers…"
      : provider.installed
        ? `${provider.name} (${provider.protocol.toUpperCase()}) · ${unique.length} model${unique.length === 1 ? "" : "s"}`
        : `Not installed — ${provider.installHint}`;
  }

  function requestBridgeCheck(refresh = false) {
    const url = (els.bridgeUrlInput?.value || state.bridgeUrl || "http://127.0.0.1:49200").trim();
    state.bridgeUrl = url;
    if (hasChrome) {
      postToWorker({ type: "CHECK_BRIDGE", bridgeUrl: url, refresh });
    } else {
      fetch(`${url.replace(/\/+$/, "")}/providers`)
        .then((r) => r.json())
        .then((d) => {
          if (d?.ok && Array.isArray(d.providers)) {
            state.bridgeOnline = true;
            state.providers = d.providers;
            renderProviderPicker();
            renderSettingsProviders();
            updateEngineLabel();
            updateBridgeStatus();
          }
        })
        .catch(() => {
          state.bridgeOnline = false;
          updateBridgeStatus();
        });
    }
  }

  /* ---------------------------------------------------------------- */
  /* GOAT-Style Interactive Reasoning Slider                          */
  /* ---------------------------------------------------------------- */

  function setEffortFromClientX(clientX) {
    const levels = state.effortLevels;
    if (levels.length < 2) return;
    const rect = els.reasoningSlider.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (levels.length - 1));
    const next = levels[idx]?.id;
    if (next && next !== state.effort) {
      applyEffort(next);
      void persistSettings();
    }
  }

  let sliderDragging = false;
  els.reasoningSlider.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    sliderDragging = true;
    els.reasoningSlider.setPointerCapture?.(e.pointerId);
    setEffortFromClientX(e.clientX);
  });
  els.reasoningSlider.addEventListener("pointermove", (e) => {
    if (!sliderDragging) return;
    setEffortFromClientX(e.clientX);
  });
  els.reasoningSlider.addEventListener("pointerup", () => {
    sliderDragging = false;
  });
  els.reasoningSlider.addEventListener("keydown", (e) => {
    const levels = state.effortLevels;
    if (levels.length < 2) return;
    const idx = Math.max(0, levels.findIndex((x) => x.id === state.effort));
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = levels[Math.min(levels.length - 1, idx + 1)].id;
      applyEffort(next);
      void persistSettings();
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      const prev = levels[Math.max(0, idx - 1)].id;
      applyEffort(prev);
      void persistSettings();
    }
  });

  renderEffortDetents();

  /* ---------------------------------------------------------------- */
  /* In-Place Morphing Composer Dock (Idle <-> Working/Paused)        */
  /* ---------------------------------------------------------------- */

  function setStatus(status, text) {
    state.running = status === "running" || status === "paused";
    state.paused = status === "paused";

    const mode = state.paused ? "paused" : state.running ? "running" : "idle";
    els.composerPill.dataset.mode = mode;

    els.attachBtn.hidden = state.running;
    els.highlightBtn.hidden = state.running;
    els.liveDot.hidden = !state.running;
    els.workingSurface.hidden = !state.running;
    els.sendBtn.hidden = state.running;
    // Keep promptInput compact & always typable in the SAME box for live steering/queuing!
    els.promptInput.hidden = false;
    if (!els.promptInput.value) els.promptInput.style.height = "";
    els.promptInput.placeholder = state.paused
      ? "Paused · type guidance, then resume"
      : state.running
      ? "Enter to steer · Ctrl+Enter to queue"
      : "Ask anything or describe a workflow…";

    els.liveDot.dataset.state = mode;
    if (text && els.liveStatus) els.liveStatus.textContent = text;
    // The open turn's header says what is happening now, so a paused run never reads as working.
    if (state.activeTurn?.toggleText) state.activeTurn.toggleText.textContent = state.paused ? "Paused" : "Working…";
    if (state.activeTurn?.traceBlock) state.activeTurn.traceBlock.dataset.paused = String(state.paused);

    if (state.running) {
      if (!state.elapsedTimer) {
        if (!state.runStartMs) state.runStartMs = performance.now();
        const updateElapsed = () => {
          if (els.liveElapsed && state.running) {
            const sec = Math.max(0, Math.floor((performance.now() - state.runStartMs) / 1000));
            els.liveElapsed.textContent = `${sec}s`;
          }
        };
        updateElapsed();
        state.elapsedTimer = setInterval(updateElapsed, 500);
      }
    } else {
      clearInterval(state.elapsedTimer);
      state.elapsedTimer = null;
      if (els.liveElapsed) els.liveElapsed.textContent = "0s";
    }

    els.pauseBtn.innerHTML = state.paused ? ICONS.play : ICONS.pause;
    els.pauseBtn.title = state.paused ? "Resume" : "Pause";
    els.pauseBtn.setAttribute("aria-label", state.paused ? "Resume" : "Pause");

    if (els.stopBtn) {
      els.stopBtn.innerHTML = ICONS.stop;
      els.stopBtn.title = "Stop";
      els.stopBtn.setAttribute("aria-label", "Stop agent");
    }

    els.sendBtn.classList.remove("is-stop");
    els.sendBtn.type = "submit";
    els.sendBtn.innerHTML = ICONS.send;
    els.sendBtn.title = "Send";
    els.sendBtn.setAttribute("aria-label", "Send prompt");
  }

  function sendSteeringUpdate(text) {
    const instruction = String(text || "").trim();
    if (!instruction) return;
    els.promptInput.value = "";
    els.promptInput.style.height = "";
    const note = document.createElement("div");
    note.className = "steer-note";
    note.textContent = `Updated instruction: ${instruction}`;
    els.thread.appendChild(note);
    scrollToBottom();
    appendTraceRow("think", `Queued live update: ${instruction.slice(0, 48)}`, "live", "ok", instruction);
    postToWorker({ type: "STEER_TASK", instruction });
  }

  function renderQueueTray() {
    if (!els.queueTray) return;
    els.queueTray.innerHTML = "";
    els.queueTray.hidden = state.queuedTasks.length === 0;
    state.queuedTasks.forEach((item, idx) => {
      const chip = document.createElement("div");
      chip.className = "attach-chip";
      const badge = document.createElement("span");
      badge.className = "attach-chip-name";
      badge.textContent = `Next ${idx + 1}: ${item.task.slice(0, 44)}${item.task.length > 44 ? "…" : ""}`;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "attach-chip-rm";
      rm.title = "Remove queued follow-up";
      rm.textContent = "×";
      rm.addEventListener("click", () => {
        state.queuedTasks.splice(idx, 1);
        renderQueueTray();
      });
      chip.append(badge, rm);
      els.queueTray.appendChild(chip);
    });
  }

  function queueFollowUp(text) {
    const task = String(text || "").trim();
    if (!task) return;
    state.queuedTasks.push({ task, attachments: state.attachments.map((a) => ({ ...a })) });
    els.promptInput.value = "";
    els.promptInput.style.height = "";
    renderQueueTray();
  }

  function drainNextQueuedTask() {
    if (state.running || !state.queuedTasks.length) return;
    const next = state.queuedTasks.shift();
    renderQueueTray();
    if (next?.task) {
      setTimeout(() => startTask(next.task), 120);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Persistent File Upload Context                                   */
  /* ---------------------------------------------------------------- */

  function renderAttachments() {
    els.attachTray.innerHTML = "";
    els.attachTray.hidden = state.attachments.length === 0;
    state.attachments.forEach((file, idx) => {
      const chip = document.createElement("div");
      chip.className = "attach-chip";
      const icon = document.createElement("span");
      icon.innerHTML = ICONS.file;
      const name = document.createElement("span");
      name.className = "attach-chip-name";
      name.textContent = file.name;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "attach-chip-rm";
      rm.title = "Remove from context";
      rm.textContent = "×";
      rm.addEventListener("click", () => {
        state.attachments.splice(idx, 1);
        renderAttachments();
      });
      chip.append(icon, name, rm);
      els.attachTray.appendChild(chip);
    });
  }

  async function handleSelectedFiles(fileList) {
    const files = [...(fileList || [])].slice(0, 6);
    for (const file of files) {
      if (state.attachments.length >= 6) break;
      const isImage = /^image\//i.test(file.type);
      const isRichDoc =
        /\.(pdf|docx|doc)$/i.test(file.name) ||
        /^(application\/pdf|application\/msword|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document)$/i.test(file.type);
      const isText =
        !isRichDoc &&
        (/^text\//i.test(file.type) ||
          /\.(txt|md|mdx|json|csv|js|ts|tsx|jsx|py|html|css|xml|yaml|yml|log|sql|sh|ps1|env|ini|toml|diff|patch)$/i.test(file.name));
      const entry = { name: file.name, type: file.type || "application/octet-stream", size: file.size };
      try {
        if (isText && file.size <= 1024 * 1024) {
          entry.textContent = (await file.text()).slice(0, 20000);
        } else if ((isImage || isRichDoc) && file.size <= 8 * 1024 * 1024) {
          // Preserve full binary as dataUrl so the bridge extracts text from PDF/DOCX/DOC
          // AND page.upload can attach the exact file to any <input type="file">!
          entry.dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ""));
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
        } else if (file.size <= 8 * 1024 * 1024) {
          const raw = file.size <= 512 * 1024 ? await file.text() : "";
          if (raw && !/\u0000/.test(raw.slice(0, 200))) {
            entry.textContent = raw.slice(0, 16000);
          } else {
            // Preserve binary attachment (e.g. .zip, .xlsx) so page.upload can attach it to <input type="file">
            entry.dataUrl = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result || ""));
              reader.onerror = reject;
              reader.readAsDataURL(file);
            });
          }
        }
      } catch {
        /* keep metadata if unreadable */
      }
      state.attachments.push(entry);
    }
    renderAttachments();
  }

  /* ---------------------------------------------------------------- */
  /* Conversation Thread & Expandable Trace Rows                      */
  /* ---------------------------------------------------------------- */

  function scrollToBottom() {
    els.thread.scrollTop = els.thread.scrollHeight;
  }

  function appendUserTurn(promptText, attachedFiles = []) {
    if (els.emptyState) els.emptyState.hidden = true;
    const row = document.createElement("div");
    row.className = "user-turn-row";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "user-copy-btn";
    copyBtn.title = "Copy prompt";
    copyBtn.setAttribute("aria-label", "Copy prompt");
    copyBtn.innerHTML = ICONS.copy;
    copyBtn.addEventListener("click", () => {
      navigator.clipboard?.writeText(promptText).catch(() => {});
      copyBtn.innerHTML = ICONS.check;
      copyBtn.classList.add("is-copied");
      clearTimeout(copyBtn._t);
      copyBtn._t = setTimeout(() => {
        copyBtn.innerHTML = ICONS.copy;
        copyBtn.classList.remove("is-copied");
      }, 1400);
    });

    const wrap = document.createElement("div");
    wrap.className = "user-turn";

    const text = document.createElement("div");
    text.className = "user-text";
    text.textContent = promptText;
    wrap.appendChild(text);

    if (attachedFiles.length) {
      const filesChip = document.createElement("div");
      filesChip.className = "tab-chip";
      const icon = document.createElement("span");
      icon.className = "tab-chip-icon";
      icon.innerHTML = ICONS.file;
      const lbl = document.createElement("span");
      lbl.className = "tab-chip-title";
      lbl.textContent = attachedFiles.map((f) => f.name).join(", ");
      filesChip.append(icon, lbl);
      wrap.appendChild(filesChip);
    }

    if (state.tabTitle) {
      const chip = document.createElement("div");
      chip.className = "tab-chip";
      const icon = document.createElement("span");
      icon.className = "tab-chip-icon";
      icon.innerHTML = ICONS.tab;
      const title = document.createElement("span");
      title.className = "tab-chip-title";
      title.textContent = state.tabTitle;
      chip.append(icon, title);
      wrap.appendChild(chip);
    }

    row.append(copyBtn, wrap);
    els.thread.appendChild(row);
    scrollToBottom();
  }

  function beginAgentTurn() {
    if (els.emptyState) els.emptyState.hidden = true;
    const turn = document.createElement("div");
    turn.className = "agent-turn";

    const traceBlock = document.createElement("div");
    traceBlock.className = "trace-block";
    traceBlock.dataset.collapsed = "false";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "trace-toggle";
    const toggleText = document.createElement("span");
    toggleText.textContent = "Working…";
    const chevron = document.createElement("span");
    chevron.innerHTML = ICONS.chevronDown;
    toggle.append(toggleText, chevron);
    toggle.addEventListener("click", () => {
      traceBlock.dataset.collapsed = traceBlock.dataset.collapsed === "true" ? "false" : "true";
    });

    const list = document.createElement("div");
    list.className = "trace-list";

    traceBlock.append(toggle, list);
    turn.appendChild(traceBlock);
    els.thread.appendChild(turn);
    scrollToBottom();

    state.runStartMs = performance.now();
    state.activeTurn = { turn, traceBlock, toggleText, list };
    return state.activeTurn;
  }

  function appendTraceRow(kind, label, metaText = "", status = "ok", detailText = "") {
    const active = state.activeTurn || beginAgentTurn();
    if (state.activeRunRecord && state.activeRunRecord.traces.length < 40) {
      state.activeRunRecord.traces.push({ kind, label, metaText, status, detailText: String(detailText || "").slice(0, 800) });
    }
    const item = document.createElement("div");
    item.className = "trace-item";

    const row = document.createElement("button");
    row.type = "button";
    row.className = "trace-row";
    row.dataset.status = status;
    row.setAttribute("aria-expanded", "false");

    const icon = document.createElement("span");
    icon.className = "trace-icon";
    icon.innerHTML = ICONS[kind] || ICONS.act;

    const txt = document.createElement("span");
    txt.className = "trace-label";
    txt.textContent = label;

    const meta = document.createElement("span");
    meta.className = "trace-meta";
    if (metaText) {
      const m = document.createElement("span");
      m.textContent = metaText;
      if (!/^\d/.test(metaText)) m.className = "trace-meta-word";
      meta.appendChild(m);
    }
    const ch = document.createElement("span");
    ch.className = "trace-chevron";
    ch.innerHTML = ICONS.chevronRight;
    meta.appendChild(ch);

    row.append(icon, txt, meta);

    const detail = document.createElement("div");
    detail.className = "trace-detail";
    detail.hidden = true;
    detail.textContent = detailText || `${label}${metaText ? ` (${metaText})` : ""}`;

    row.addEventListener("click", () => {
      const expanded = row.getAttribute("aria-expanded") === "true";
      row.setAttribute("aria-expanded", String(!expanded));
      detail.hidden = expanded;
      if (!expanded) scrollToBottom();
    });

    item.append(row, detail);
    active.list.appendChild(item);
    scrollToBottom();
  }

  function appendInlineFormatted(parent, text) {
    const str = String(text ?? "");
    const tokenRe = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|\*[^*\n]+\*)/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(str)) !== null) {
      if (m.index > last) parent.appendChild(document.createTextNode(str.slice(last, m.index)));
      const tok = m[0];
      if (tok.startsWith("**") && tok.endsWith("**")) {
        const strong = document.createElement("strong");
        strong.textContent = tok.slice(2, -2);
        parent.appendChild(strong);
      } else if (tok.startsWith("`") && tok.endsWith("`")) {
        const code = document.createElement("code");
        code.textContent = tok.slice(1, -1);
        parent.appendChild(code);
      } else if (tok.startsWith("[")) {
        const lm = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
        if (lm) {
          const a = document.createElement("a");
          a.href = lm[2];
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.textContent = lm[1];
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(tok));
        }
      } else if (tok.startsWith("*") && tok.endsWith("*")) {
        const em = document.createElement("em");
        em.textContent = tok.slice(1, -1);
        parent.appendChild(em);
      }
      last = tokenRe.lastIndex;
    }
    if (last < str.length) parent.appendChild(document.createTextNode(str.slice(last)));
  }

  /**
   * Renders assistant summaries with crisp Markdown typography (paragraphs, bullet &
   * numbered lists, headings, bold, inline code, links) — and auto-splits inline
   * "1) ... 2) ... 3) ..." runs into clean readable list items!
   */
  function renderFormattedProse(container, rawMessage, isError = false) {
    container.innerHTML = "";
    const text = String(rawMessage ?? "").replace(/\r\n/g, "\n").trim();
    if (!text) return;
    if (isError) {
      container.textContent = text;
      return;
    }

    // Auto-split single-line inline numbered lists like: `1) "Foo" — bar. 2) "Baz" — qux.`
    let normalized = text;
    if (!normalized.includes("\n") && /(?:^|\s)1[.)]\s+.+\s+2[.)]\s+/.test(normalized)) {
      normalized = normalized.replace(/\s+(?=\d+[.)]\s+)/g, "\n");
    }

    const lines = normalized.split("\n");
    let listEl = null;
    let listTag = null;
    let paraLines = [];

    const flushPara = () => {
      if (!paraLines.length) return;
      const p = document.createElement("p");
      appendInlineFormatted(p, paraLines.join(" "));
      container.appendChild(p);
      paraLines = [];
    };
    const flushList = () => {
      listEl = null;
      listTag = null;
    };

    const parseTableRow = (rowStr) =>
      rowStr
        .trim()
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => c.trim());
    const isTableSep = (rowStr) => /^\|?[\s:]*-{2,}[\s:]*(?:\|[\s:]*-{2,}[\s:]*)+\|?$/.test(rowStr.trim());

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) {
        flushPara();
        flushList();
        continue;
      }
      // GitHub-Flavored Markdown table (`| Col A | Col B |` + `| --- | --- |` + rows)
      if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        flushPara();
        flushList();
        const wrap = document.createElement("div");
        wrap.className = "prose-table-wrap";
        const table = document.createElement("table");
        table.className = "prose-table";
        const thead = document.createElement("thead");
        const htr = document.createElement("tr");
        for (const cell of parseTableRow(line)) {
          const th = document.createElement("th");
          appendInlineFormatted(th, cell);
          htr.appendChild(th);
        }
        thead.appendChild(htr);
        table.appendChild(thead);

        const tbody = document.createElement("tbody");
        i += 2;
        while (i < lines.length && lines[i].trim().includes("|") && !isTableSep(lines[i])) {
          const tr = document.createElement("tr");
          for (const cell of parseTableRow(lines[i])) {
            const td = document.createElement("td");
            appendInlineFormatted(td, cell);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
          i += 1;
        }
        i -= 1;
        table.appendChild(tbody);
        wrap.appendChild(table);
        container.appendChild(wrap);
        continue;
      }
      if (/^[-*_]{3,}$/.test(line)) {
        flushPara();
        flushList();
        const hr = document.createElement("hr");
        hr.className = "prose-hr";
        container.appendChild(hr);
        continue;
      }
      const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
      const boldHeadingMatch = !hMatch && line.match(/^\*\*([^*]{2,80})\*\*:?$/);
      if (hMatch || boldHeadingMatch) {
        flushPara();
        flushList();
        const h = document.createElement("div");
        h.className = "prose-heading";
        appendInlineFormatted(h, hMatch ? hMatch[2] : boldHeadingMatch[1]);
        container.appendChild(h);
        continue;
      }
      const olMatch = line.match(/^(\d+)[.)]\s+(.+)$/);
      if (olMatch) {
        flushPara();
        if (listTag !== "ol") {
          listEl = document.createElement("ol");
          listTag = "ol";
          container.appendChild(listEl);
        }
        const li = document.createElement("li");
        appendInlineFormatted(li, olMatch[2]);
        listEl.appendChild(li);
        continue;
      }
      const ulMatch = line.match(/^[-*•]\s+(.+)$/);
      if (ulMatch) {
        flushPara();
        if (listTag !== "ul") {
          listEl = document.createElement("ul");
          listTag = "ul";
          container.appendChild(listEl);
        }
        const li = document.createElement("li");
        appendInlineFormatted(li, ulMatch[1]);
        listEl.appendChild(li);
        continue;
      }
      flushList();
      paraLines.push(line);
    }
    flushPara();
  }

  function finalizeAgentTurn(message, { isError = false, totalMs = null, status = null, skipHistorySave = false } = {}) {
    clearTimeout(state.stopSafetyTimer);
    state.stopSafetyTimer = null;
    const active = state.activeTurn || beginAgentTurn();
    const elapsedMs = totalMs ?? Math.round(performance.now() - state.runStartMs);
    const elapsedSec = (elapsedMs / 1000).toFixed(1);
    const runStatus = status || (isError ? "error" : "done");
    active.toggleText.textContent =
      runStatus === "stopped" ? `Stopped after ${elapsedSec}s` : runStatus === "error" ? `Failed after ${elapsedSec}s` : `Worked for ${elapsedSec}s`;
    active.traceBlock.dataset.paused = "false";

    const prose = document.createElement("div");
    prose.className = isError ? "prose is-error" : "prose";
    renderFormattedProse(prose, message, isError);

    const foot = document.createElement("div");
    foot.className = "prose-foot";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "copy-btn";
    copy.title = "Copy response";
    copy.innerHTML = ICONS.copy;
    copy.addEventListener("click", () => {
      navigator.clipboard?.writeText(message).catch(() => {});
    });
    const ts = document.createElement("span");
    ts.textContent = formatTime();
    foot.append(copy, ts);

    active.turn.append(prose, foot);
    if (!skipHistorySave && state.activeRunRecord) {
      state.chatHistory.unshift({
        ...state.activeRunRecord,
        summary: String(message || "").slice(0, 2000),
        status: status || (isError ? "error" : "done"),
        totalMs: elapsedMs,
      });
      state.chatHistory = state.chatHistory.slice(0, 40);
      state.activeRunRecord = null;
      void persistHistory();
      if (els.historyView && !els.historyView.hidden) renderHistoryList();
    }
    state.activeTurn = null;
    scrollToBottom();
  }

  function describeAction(tool, rawLabel) {
    // Quote what was acted on, so 'Typed into "Where to?"' reads as a sentence.
    const label = rawLabel ? `“${String(rawLabel).replace(/^["“]|["”]$/g, "")}”` : "";
    if (tool === "page.type") return `Typed into ${label || "field"}`;
    if (tool === "page.typeAt") return "Typed at coordinates";
    if (tool === "page.click") return `Clicked ${label || "element"}`;
    if (tool === "page.clickAt") return "Clicked coordinates";
    if (tool === "desktop.launch") return `Opened ${/^calc$/i.test(String(rawLabel)) ? "Calculator" : rawLabel || "an app"}`;
    if (tool === "desktop.click") return `Clicked ${label || "control"}`;
    if (tool === "desktop.fill") return `Typed into ${label || "field"}`;
    if (tool === "desktop.key") return `Pressed ${rawLabel || "a key"}`;
    if (tool === "desktop.type") return "Typed text";
    if (tool === "desktop.wait") return `Waited for ${label || "the app"}`;
    if (tool === "desktop.read") return "Read the app";
    if (tool === "desktop.scroll") return `Scrolled to ${label || "the end"}`;
    if (tool === "desktop.clickRef") return `Clicked ${label || "UI control"}`;
    if (tool === "desktop.fillRef") return `Filled ${label || "UI control"}`;
    if (tool === "page.select") return `Selected option in ${label || "dropdown"}`;
    if (tool === "page.scroll") return "Scrolled page";
    if (tool === "page.press") return `Pressed ${rawLabel || "a key"}`;
    if (tool === "page.find") return `Searched the page for ${rawLabel ? `"${rawLabel}"` : "text"}`;
    if (tool === "page.navigate") return `Opened ${rawLabel || "a page"}`;
    if (tool === "tabs.open") return `Opened a new tab ${rawLabel || ""}`.trim();
    if (tool === "tabs.switch") return `Switched to tab ${rawLabel || ""}`.trim();
    if (tool === "tabs.back") return "Switched back to previous tab";
    if (tool === "tabs.list") return "Listed open tabs";
    if (tool === "page.copyAll") return `Copied page text to memory${rawLabel ? ` (${rawLabel})` : ""}`;
    if (tool === "page.pasteMemory") return `Pasted saved text into ${label || "field"}`;
    if (tool === "page.waitResponse") return "Waited for streaming response";
    if (tool === "page.googleLens") return "Solved region with Google Lens";
    if (tool === "memory.save") return `Saved to memory${rawLabel ? ` (${rawLabel})` : ""}`;
    if (tool === "page.wait") return "Waited for page update";
    return `${tool} ${rawLabel || ""}`.trim();
  }

  function handleAgentEvent(event) {
    switch (event.type) {
      case "tab":
        state.tabTitle = event.title || "Current tab";
        state.tabUrl = event.url || "";
        if (els.emptyTabHint) els.emptyTabHint.textContent = state.tabTitle;
        if (els.topTabLabel) els.topTabLabel.textContent = state.tabTitle;
        break;
      case "bridge_health":
        state.bridgeOnline = Boolean(event.ok);
        updateBridgeStatus();
        if (els.bridgeHint) {
          els.bridgeHint.textContent = event.ok
            ? `Bridge ready (${event.provider || state.provider}:${event.model || state.model})`
            : "Offline — double-click start-bridge.cmd or run agate bridge";
        }
        if (event.ok) requestModelEfforts(state.provider, state.model);
        break;
      case "model_efforts":
        if (Array.isArray(event.efforts)) {
          state.modelEffortsCache[`${event.provider}:${event.model}`] = event.efforts;
        }
        if (event.provider === state.provider && event.model === state.model) {
          setEffortLevels(event.efforts || [], state.effort || event.currentEffort);
        }
        break;
      case "providers":
        if (Array.isArray(event.providers) && event.providers.length) {
          state.providers = event.providers;
          state.providersLoaded = true;
          if (hasChrome && chrome.storage?.local) {
            chrome.storage.local.set({ cachedProviders: event.providers }).catch(() => {});
          }
          const cur = state.providers.find((p) => p.id === state.provider);
          if (cur && !cur.installed && event.activeProvider) {
            state.provider = event.activeProvider;
            state.model = event.activeModel || state.model;
            state.pickerProvider = state.provider;
          }
          updateEngineLabel();
          updateBridgeStatus();
          renderSettingsProviders();
          if (!els.modelPopover.hidden) renderProviderPicker();
        }
        break;
      case "resume_run": {
        if (!state.activeTurn) {
          if (els.emptyState) els.emptyState.hidden = true;
          const prevTab = state.tabTitle;
          if (event.tabTitle) state.tabTitle = event.tabTitle;
          appendUserTurn(event.task || "Active task", []);
          state.activeRunRecord = {
            id: `${event.startedAt || Date.now()}-resumed`,
            prompt: event.task || "Active task",
            tabTitle: event.tabTitle || prevTab || "Tab",
            tabUrl: event.tabUrl || "",
            timestamp: event.startedAt || Date.now(),
            traces: [],
          };
          beginAgentTurn();
          for (const ev of event.events || []) {
            handleAgentEvent(ev);
          }
          state.tabTitle = prevTab;
        }
        setStatus(event.state || "running", event.message || "Working…");
        break;
      }
      case "state":
        setStatus(event.state, event.message);
        break;
      case "handoff": {
        appendTraceRow(
          "warn",
          `Your turn (${event.kind || "check"})`,
          "handoff",
          "warn",
          event.reason || "Complete the check in the tab, then resume.",
        );
        if (state.activeTurn?.answerEl) {
          const bar = document.createElement("div");
          bar.className = "handoff-bar";
          bar.style.cssText = "display:flex;gap:8px;align-items:center;margin:6px 0 2px;flex-wrap:wrap;";
          const takeBtn = document.createElement("button");
          takeBtn.type = "button";
          takeBtn.textContent = "Take Control (Show Tab)";
          takeBtn.style.cssText = "padding:4px 10px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);background:rgba(124,58,237,0.22);color:inherit;font-size:12px;cursor:pointer;";
          takeBtn.addEventListener("click", () => postToWorker({ type: "TAKE_CONTROL", tabId: event.tabId }));
          const backBtn = document.createElement("button");
          backBtn.type = "button";
          backBtn.textContent = "Hand Back";
          backBtn.style.cssText = "padding:4px 10px;border-radius:6px;border:1px solid rgba(255,255,255,0.14);background:transparent;color:inherit;font-size:12px;cursor:pointer;";
          backBtn.addEventListener("click", () => {
            postToWorker({ type: "HAND_BACK" });
            bar.remove();
          });
          bar.append(takeBtn, backBtn);
          state.activeTurn.answerEl.appendChild(bar);
        }
        break;
      }
      case "observation":
        appendTraceRow("observe", `Read tab (${event.elementCount} items)`, `${event.observeMs}ms`, "ok", event.detail || "");
        break;
      case "decision":
        if (event.thought) {
          appendTraceRow("think", event.thought, `${event.decideMs}ms`, "ok", event.detail || event.thought);
        }
        break;
      case "action": {
        const verdict = event.verdict || (event.ok ? "confirmed" : "error");
        const status = verdict === "confirmed" ? "ok" : verdict === "suspected_noop" ? "warn" : "error";
        const suffix = status === "warn" ? "no change" : status === "error" ? "failed" : `${event.actionMs}ms`;
        appendTraceRow(
          status === "ok" ? "act" : "warn",
          describeAction(event.tool, event.label),
          suffix,
          status,
          event.detail || "",
        );
        break;
      }
      case "done":
        setStatus("idle");
        finalizeAgentTurn(event.summary || "Done.", { totalMs: event.totalMs, status: "done" });
        drainNextQueuedTask();
        break;
      case "stopped":
        setStatus("idle");
        finalizeAgentTurn(event.reason || "Stopped.", { isError: true, status: "stopped" });
        break;
      case "error":
        setStatus("idle");
        finalizeAgentTurn(event.error || "Something went wrong.", { isError: true, status: "error" });
        break;
      default:
        break;
    }
  }

  let portReconnectTimer = null;

  function startPortKeepalive() {
    clearInterval(state.keepaliveTimer);
    state.keepaliveTimer = setInterval(() => {
      if (state.port) {
        try { state.port.postMessage({ type: "PING" }); } catch { state.port = null; ensurePort(); }
      }
    }, 18000);
  }

  function ensurePort() {
    if (!hasChrome) {
      state.tabTitle = "Inbox (321) — Gmail";
      if (els.emptyTabHint) els.emptyTabHint.textContent = state.tabTitle;
      if (els.topTabLabel) els.topTabLabel.textContent = state.tabTitle;
      return null;
    }
    if (state.port) return state.port;
    const port = chrome.runtime.connect({ name: "ua-sidepanel" });
    state.port = port;
    startPortKeepalive();
    port.onMessage.addListener((msg) => handleAgentEvent(msg));
    port.onDisconnect.addListener(() => {
      if (state.port === port) state.port = null;
      clearInterval(state.keepaliveTimer);
      state.keepaliveTimer = null;
      // Auto-reconnect silently if Chrome idled the MV3 Service Worker so the side panel NEVER stays disconnected!
      clearTimeout(portReconnectTimer);
      portReconnectTimer = setTimeout(() => {
        if (!state.port) ensurePort();
      }, 350);
    });
    port.postMessage({ type: "INIT" });
    return port;
  }

  function postToWorker(msg) {
    const port = ensurePort();
    if (!port) return false;
    try {
      port.postMessage(msg);
      return true;
    } catch {
      state.port = null;
      const fresh = ensurePort();
      if (!fresh) return false;
      fresh.postMessage(msg);
      return true;
    }
  }

  async function loadSettings() {
    if (!hasChrome || !chrome.storage?.local) {
      updateEngineLabel();
      applyEffort(state.effort);
      renderSettingsProviders();
      return;
    }
    const saved = await chrome.storage.local.get([
      "bridgeUrl",
      "acpUrl",
      "provider",
      "model",
      "acpModel",
      "effort",
      "effortDefaultV2",
      "customModels",
      "cachedProviders",
      "theme",
      "transport",
      "showVisuals",
      "autoHighlight",
      "daemonUrl",
      "daemonToken",
      "maxSteps",
      "chatHistory",
    ]);
    if (Array.isArray(saved.chatHistory)) {
      state.chatHistory = saved.chatHistory.slice(0, 40);
    }
    if (Array.isArray(saved.cachedProviders) && saved.cachedProviders.length) {
      state.providers = saved.cachedProviders;
      state.providersLoaded = true;
    }
    if (saved.bridgeUrl || saved.acpUrl) {
      state.bridgeUrl = saved.bridgeUrl || saved.acpUrl;
      els.bridgeUrlInput.value = state.bridgeUrl;
    }
    if (saved.provider) {
      state.provider = saved.provider;
      state.pickerProvider = saved.provider;
    }
    if (saved.model || saved.acpModel) {
      state.model = saved.model || saved.acpModel;
    }
    // Migrate retired GPT-5.x/o4 selections to the enabled GPT-6 series so the
    // picker never keeps sending a model the local Codex now rejects.
    if (state.provider === "codex" && /^(gpt-5\b|gpt-5\.|o4-mini|gpt-4)/i.test(state.model || "")) {
      const codex = state.providers.find((p) => p.id === "codex");
      state.model = codex?.defaultModel || "gpt-6.2-sol";
      await chrome.storage.local.set({ model: state.model });
    }
    // beam-free / tidepool-alpha-free were retired upstream: never keep sending a dead model.
    if (state.provider === "opencode" && /(?:^|\/)(beam-free|tidepool-alpha-free)$/i.test(state.model || "")) {
      state.model = "opencode/deepseek-v4.1-flash-free";
      await chrome.storage.local.set({ model: state.model });
    }
    if (saved.effort) {
      state.effort = saved.effort;
    }
    // Browser tasks are short tool loops: low effort is faster and just as accurate. Reset an old
    // high default once; any choice the user makes afterwards is kept.
    if (!saved.effortDefaultV2) {
      if (/^(high|xhigh|max)$/i.test(state.effort || "")) state.effort = "low";
      await chrome.storage.local.set({ effort: state.effort, effortDefaultV2: true });
    }
    if (saved.customModels && typeof saved.customModels === "object") {
      state.customModels = saved.customModels;
    }
    applyTheme(saved.theme || "dark");
    applyTransport(saved.transport || "fast-dom");
    applyEffort(state.effort);
    requestModelEfforts(state.provider, state.model);
    if (typeof saved.showVisuals === "boolean") {
      state.showVisuals = saved.showVisuals;
      els.visualToggle.checked = saved.showVisuals;
    }
    if (typeof saved.autoHighlight === "boolean") {
      state.autoHighlight = saved.autoHighlight;
      els.highlightToggle.checked = saved.autoHighlight;
    }
    if (saved.maxSteps !== undefined && saved.maxSteps !== null) {
      // Migrate legacy fixed defaults (15/20/25) to 0 (Unlimited goal mode)
      const n = Number(saved.maxSteps);
      const migrated = !Number.isFinite(n) || n <= 0 || n === 15 || n === 20 || n === 25 ? 0 : Math.min(500, n);
      state.maxSteps = migrated;
      els.maxStepsVal.textContent = state.maxSteps === 0 ? "∞" : String(state.maxSteps);
      if (migrated !== n && hasChrome && chrome.storage?.local) {
        chrome.storage.local.set({ maxSteps: 0 }).catch(() => {});
      }
    } else {
      state.maxSteps = 0;
      els.maxStepsVal.textContent = "∞";
    }
    if (saved.daemonUrl) {
      els.daemonToggle.checked = true;
      els.daemonFields.hidden = false;
      els.daemonUrlInput.value = saved.daemonUrl;
    }
    if (saved.daemonToken) els.daemonTokenInput.value = saved.daemonToken;
    updateEngineLabel();
    renderSettingsProviders();
    requestBridgeCheck(false);
  }

  function startTask(taskText) {
    const task = String(taskText || "").trim();
    if (!task || state.running) return;
    // Keep uploaded attachments active in session context until user removes them or starts New Chat
    const activeAttachments = state.attachments.map((a) => ({ ...a }));

    appendUserTurn(task, activeAttachments);
    state.activeRunRecord = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      prompt: task,
      tabTitle: state.tabTitle || "Tab",
      tabUrl: state.tabUrl || "",
      timestamp: Date.now(),
      traces: [],
    };
    beginAgentTurn();
    els.promptInput.value = "";
    els.promptInput.style.height = "";
    closePopovers();
    setStatus("running", "Working…");

    const sent = postToWorker({
      type: "START_TASK",
      task,
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      attachments: activeAttachments,
      transport: state.transport,
      showVisuals: state.showVisuals,
      autoHighlight: state.autoHighlight,
    });

    if (!sent) {
      handleAgentEvent({
        type: "error",
        error: "Extension service worker is not available. Reload the extension in edge://extensions or chrome://extensions.",
      });
      return;
    }

    startPortKeepalive();
  }

  // Prevent clicks inside popovers from bubbling to the document close listener
  els.modelPopover.addEventListener("click", (e) => e.stopPropagation());
  els.reasoningPopover.addEventListener("click", (e) => e.stopPropagation());

  els.promptInput.addEventListener("input", () => {
    if (!els.promptInput.value) {
      els.promptInput.style.height = "";
      return;
    }
    els.promptInput.style.height = "auto";
    els.promptInput.style.height = `${Math.min(96, els.promptInput.scrollHeight)}px`;
  });

  els.highlightBtn.addEventListener("click", () => {
    state.highlightsActive = !state.highlightsActive;
    els.highlightBtn.setAttribute("aria-pressed", String(state.highlightsActive));
    els.highlightBtn.title = state.highlightsActive ? "Hide element labels" : "Show what Agate can click on this page";
    postToWorker({ type: state.highlightsActive ? "HIGHLIGHT_PAGE" : "CLEAR_HIGHLIGHTS" });
  });

  els.attachBtn.addEventListener("click", () => els.fileInput.click());
  els.fileInput.addEventListener("change", () => {
    void handleSelectedFiles(els.fileInput.files);
    els.fileInput.value = "";
  });

  els.modelTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = els.modelPopover.hidden;
    closePopovers();
    if (opening) {
      els.modelPopover.hidden = false;
      els.modelTrigger.setAttribute("aria-expanded", "true");
      state.pickerProvider = state.provider;
      els.modelSearchInput.value = "";
      renderProviderPicker();
      requestBridgeCheck(false);
      els.modelSearchInput.focus();
    }
  });

  els.reasoningTrigger.addEventListener("click", (e) => {
    e.stopPropagation();
    requestModelEfforts(state.provider, state.model);
    if (!state.effortSupported) return;
    const opening = els.reasoningPopover.hidden;
    closePopovers();
    if (opening) {
      els.reasoningPopover.hidden = false;
      els.reasoningTrigger.setAttribute("aria-expanded", "true");
      requestAnimationFrame(() => applyEffort(state.effort));
    }
  });

  els.reasoningModelLink.addEventListener("click", (e) => {
    e.stopPropagation();
    closePopovers();
    els.modelPopover.hidden = false;
    els.modelTrigger.setAttribute("aria-expanded", "true");
    state.pickerProvider = state.provider;
    els.modelSearchInput.value = "";
    renderProviderPicker();
    requestBridgeCheck(false);
    els.modelSearchInput.focus();
  });

  els.refreshProvidersBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    requestBridgeCheck(true);
  });
  els.modelSearchInput.addEventListener("input", () => renderModelList());

  els.settingsTrigger.addEventListener("click", () => {
    closePopovers();
    els.settingsView.hidden = false;
    requestBridgeCheck(false);
  });

  els.closeSettingsBtn.addEventListener("click", () => {
    els.settingsView.hidden = true;
  });

  els.bridgeUrlInput.addEventListener("change", () => {
    void persistSettings();
    requestBridgeCheck(false);
  });

  els.checkBridgeBtn.addEventListener("click", () => {
    state.bridgeOnline = null;
    updateBridgeStatus();
    requestBridgeCheck(true);
  });

  els.settingsTabs.forEach((btn) =>
    btn.addEventListener("click", () => selectSettingsTab(btn.dataset.settingsTab)),
  );

  els.themeButtons.forEach((btn) =>
    btn.addEventListener("click", () => {
      applyTheme(btn.dataset.themeValue);
      void persistSettings();
    }),
  );

  els.transportButtons.forEach((btn) =>
    btn.addEventListener("click", () => {
      applyTransport(btn.dataset.transportValue);
      void persistSettings();
    }),
  );

  els.visualToggle.addEventListener("change", () => void persistSettings());
  els.highlightToggle.addEventListener("change", () => void persistSettings());
  els.daemonToggle.addEventListener("change", () => {
    els.daemonFields.hidden = !els.daemonToggle.checked;
    void persistSettings();
  });
  els.daemonUrlInput.addEventListener("change", () => void persistSettings());
  els.daemonTokenInput.addEventListener("change", () => void persistSettings());

  els.stepMinusBtn.addEventListener("click", () => {
    state.maxSteps = state.maxSteps <= 5 ? 0 : state.maxSteps - 5;
    els.maxStepsVal.textContent = state.maxSteps === 0 ? "∞" : String(state.maxSteps);
    void persistSettings();
  });

  els.stepPlusBtn.addEventListener("click", () => {
    state.maxSteps = state.maxSteps === 0 ? 30 : Math.min(500, state.maxSteps + 10);
    els.maxStepsVal.textContent = state.maxSteps === 0 ? "∞" : String(state.maxSteps);
    void persistSettings();
  });

  els.clearBtn.addEventListener("click", () => {
    els.thread.innerHTML = "";
    state.activeTurn = null;
    state.attachments = [];
    renderAttachments();
    if (els.emptyState) {
      els.emptyState.hidden = false;
      els.thread.appendChild(els.emptyState);
    }
    state.highlightsActive = false;
    els.highlightBtn.setAttribute("aria-pressed", "false");
    postToWorker({ type: "CLEAR_HIGHLIGHTS" });
    postToWorker({ type: "RESET_SESSION" });
  });

  els.pauseBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (state.running) {
      const nextPaused = !state.paused;
      setStatus(nextPaused ? "paused" : "running", nextPaused ? "Paused" : "Resuming…");
    }
    const sent = postToWorker({ type: "TOGGLE_PAUSE" });
    if (!sent && hasChrome && chrome.runtime?.sendMessage) {
      chrome.runtime.sendMessage({ type: "OVERLAY_TOGGLE_PAUSE" }, () => void chrome.runtime.lastError);
    }
  });

  if (els.historyTrigger && els.historyView) {
    els.historyTrigger.addEventListener("click", () => {
      closePopovers();
      if (els.settingsView) els.settingsView.hidden = true;
      renderHistoryList();
      els.historyView.hidden = false;
    });
  }
  if (els.closeHistoryBtn && els.historyView) {
    els.closeHistoryBtn.addEventListener("click", () => {
      els.historyView.hidden = true;
    });
  }
  if (els.clearHistoryBtn) {
    els.clearHistoryBtn.addEventListener("click", () => {
      state.chatHistory = [];
      renderHistoryList();
      void persistHistory();
    });
  }

  if (els.stopBtn) {
    els.stopBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (els.liveStatus) els.liveStatus.textContent = "Stopping…";
      const sent = postToWorker({ type: "STOP_TASK" });
      if (!sent && hasChrome && chrome.runtime?.sendMessage) {
        chrome.runtime.sendMessage({ type: "OVERLAY_STOP" }, () => void chrome.runtime.lastError);
      }
      clearTimeout(state.stopSafetyTimer);
      state.stopSafetyTimer = setTimeout(() => {
        if (state.running) {
          setStatus("idle");
          finalizeAgentTurn("Stopped by user.", { isError: true, status: "stopped" });
        }
      }, 900);
    });
  }

  els.composerForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (state.running) sendSteeringUpdate(els.promptInput.value);
    else startTask(els.promptInput.value);
  });

  els.promptInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (state.running) {
        if (e.ctrlKey || e.metaKey) queueFollowUp(els.promptInput.value);
        else sendSteeringUpdate(els.promptInput.value);
      } else {
        startTask(els.promptInput.value);
      }
    }
  });

  document.querySelectorAll(".suggestions .suggestion").forEach((btn) =>
    btn.addEventListener("click", () => startTask(btn.dataset.prompt)),
  );

  document.addEventListener("click", () => closePopovers());

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!els.modelPopover.hidden || !els.reasoningPopover.hidden) {
        closePopovers();
      } else if (els.historyView && !els.historyView.hidden) {
        els.historyView.hidden = true;
      } else if (!els.settingsView.hidden) {
        els.settingsView.hidden = true;
      }
    }
  });

  setStatus("idle");
  void loadSettings();
  ensurePort();
})();
