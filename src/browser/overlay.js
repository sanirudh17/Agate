export const OVERLAY_VARIANTS = {
  comet: {
    showGlow: true,
    blockInput: true,
    busyCursor: true,
    defaultLabel: "Agate is taking over",
    pauseLabel: "Pause",
    resumeLabel: "Resume",
    badge: null,
  },
  aside: {
    showGlow: false,
    showBorder: true,
    showCursor: true,
    blockInput: false,
    busyCursor: false,
    defaultLabel: "Agate is taking over",
    pauseLabel: "Pause",
    resumeLabel: "Resume",
    badge: null,
  },
  trycua: {
    showGlow: false,
    showBorder: true,
    showCursor: true,
    blockInput: false,
    busyCursor: false,
    defaultLabel: "Agate is taking over",
    pauseLabel: "Pause",
    resumeLabel: "Resume",
    badge: null,
  },
  dia: {
    showGlow: false,
    showBorder: true,
    showCursor: true,
    blockInput: false,
    busyCursor: false,
    defaultLabel: "Agate is taking over",
    pauseLabel: "Pause",
    resumeLabel: "Resume",
    badge: null,
  },
  universal: {
    showGlow: false,
    showBorder: true,
    showCursor: true,
    blockInput: false,
    busyCursor: false,
    defaultLabel: "Agate is taking over",
    pauseLabel: "Pause",
    resumeLabel: "Resume",
    badge: null,
  },
};

const OVERLAY_CSS = String.raw`
  :host { all: initial; }
  *, *::before, *::after { box-sizing: border-box; }
  .glow, .ring, .hairline-border, .pill { font-family: "Geist", "Inter", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif; }
  .hairline-border {
    position: fixed; inset: 0; pointer-events: none;
    box-shadow:
      inset 0 0 0 2.5px rgba(154, 116, 204, 0.90),
      inset 0 0 20px 4px rgba(132, 92, 186, 0.56),
      inset 0 0 50px 10px rgba(102, 68, 152, 0.32);
    animation: agent-glow-breathe 3.0s ease-in-out infinite;
    opacity: 1;
  }
  @keyframes agent-glow-breathe {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.78; }
  }
  .agent-cursor {
    position: fixed; top: 0; left: 0; pointer-events: none;
    transform: translate3d(-100px, -100px, 0);
    opacity: 0;
    transition: transform 180ms cubic-bezier(0.16, 1, 0.3, 1), opacity 160ms ease;
    will-change: transform, opacity;
    z-index: 2;
  }
  .agent-cursor.active { opacity: 1; }
  .agent-cursor svg { display: block; overflow: visible; }
  .agent-cursor .cursor-ring {
    position: absolute; top: -8px; left: -8px; width: 20px; height: 20px;
    border-radius: 999px; border: 1.75px solid rgba(185, 163, 210, 0.95);
    box-shadow: 0 0 10px rgba(146, 119, 176, 0.55);
    opacity: 0; transform: scale(0.4);
  }
  .agent-cursor.clicking .cursor-ring {
    animation: agent-ripple 280ms ease-out forwards;
  }
  @keyframes agent-ripple {
    0% { opacity: 0.95; transform: scale(0.4); }
    100% { opacity: 0; transform: scale(2.1); }
  }
  .glow {
    position: fixed; inset: 0; pointer-events: none;
    box-shadow:
      inset 0 0 0 2.5px rgba(154, 116, 204, 0.92),
      inset 0 0 24px 5px rgba(132, 92, 186, 0.60),
      inset 0 0 56px 12px rgba(102, 68, 152, 0.34);
    opacity: 1;
  }
  .ring {
    position: fixed; inset: 0; pointer-events: none;
    border: 2px solid rgba(154, 116, 204, 0.72);
    opacity: 0.92;
  }
  .pill {
    position: fixed; left: 50%; top: 12px; transform: translateX(-50%);
    display: inline-flex; align-items: center;
    height: 34px; padding: 0 6px 0 11px;
    pointer-events: auto;
    background: linear-gradient(180deg, rgba(24, 24, 30, 0.95) 0%, rgba(13, 13, 17, 0.95) 100%);
    backdrop-filter: blur(22px) saturate(140%);
    color: #ededef; border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 999px;
    font-size: 12px; font-weight: 500; line-height: 1; letter-spacing: -0.012em;
    box-shadow:
      0 12px 32px -4px rgba(0, 0, 0, 0.56),
      0 2px 6px rgba(0, 0, 0, 0.35),
      inset 0 1px 0 rgba(255, 255, 255, 0.10);
    user-select: none;
    z-index: 4;
  }
  .pill-left { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; width: 13px; height: 13px; }
  .dot { flex-shrink: 0; width: 7px; height: 7px; border-radius: 999px; background: #b9a3d2; box-shadow: 0 0 0 3px rgba(146, 119, 176, 0.28), 0 0 10px rgba(185, 163, 210, 0.72); animation: agent-pulse 1.6s ease-in-out infinite; }
  .pill[data-state="paused"] .dot { background: #d49b6a; box-shadow: 0 0 0 3px rgba(212, 155, 106, 0.24); animation: none; }
  .pill[data-state="done"] .dot { background: #34d399; box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.24); animation: none; }
  .pill[data-state="stopped"] .dot { background: #f06e75; box-shadow: 0 0 0 3px rgba(240, 110, 117, 0.24); animation: none; }
  @keyframes agent-pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.52; transform: scale(0.84); } }
  .label { display: inline-flex; align-items: center; justify-content: center; flex: 1 1 auto; min-width: 72px; max-width: 300px; height: 100%; padding: 0 12px; color: #ededef; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1; text-box-trim: trim-both; text-box-edge: cap alphabetic; }
  .pill-actions { display: inline-flex; align-items: center; justify-content: flex-end; gap: 4px; flex-shrink: 0; height: 18px; padding-left: 8px; border-left: 1px solid rgba(255, 255, 255, 0.12); }
  button.icon-btn {
    appearance: none; border: 1px solid rgba(255, 255, 255, 0.12); cursor: pointer; color: #ededef;
    background: rgba(255, 255, 255, 0.07); border-radius: 999px;
    width: 22px; height: 22px; padding: 0; margin: 0;
    display: inline-flex; align-items: center; justify-content: center;
    transition: background-color 140ms ease, transform 110ms ease, border-color 140ms ease;
  }
  button.icon-btn svg { display: block; pointer-events: none; }
  button.icon-btn:hover { background: rgba(255, 255, 255, 0.18); border-color: rgba(255, 255, 255, 0.24); }
  button.icon-btn:active { transform: scale(0.92); }
  button.icon-btn.stop { color: #f6a4a9; border-color: rgba(240, 110, 117, 0.30); background: rgba(240, 110, 117, 0.15); }
  button.icon-btn.stop:hover { background: rgba(240, 110, 117, 0.28); }
  [hidden] { display: none !important; }
`;

/**
 * Build the self-contained, Trusted-Types-CSP-safe overlay + input-blocking script
 * (uses zero `innerHTML` so it renders cleanly on accounts.google.com, Gmail, Docs, YouTube).
 */
export function buildOverlayScript({
  variant = "universal",
  label,
  blockInput,
} = {}) {
  const base = OVERLAY_VARIANTS[variant] ?? OVERLAY_VARIANTS.universal;
  const resolvedBlockInput = typeof blockInput === "boolean" ? blockInput : base.blockInput;
  const resolvedLabel = label ?? base.defaultLabel;
  const showGlow = variant === "comet" || resolvedBlockInput;
  const showBorder = Boolean(base.showBorder) && !showGlow;
  const showCursor = base.showCursor !== false;
  const busyCursor = variant === "comet" || resolvedBlockInput;

  return String.raw`
(() => {
  const VARIANT = ${JSON.stringify(variant)};
  const PAUSE_LABEL = ${JSON.stringify(base.pauseLabel)};
  const RESUME_LABEL = ${JSON.stringify(base.resumeLabel)};
  const DEFAULT_LABEL = ${JSON.stringify(resolvedLabel)};
  const BADGE_TEXT = ${JSON.stringify(base.badge ?? "")};
  const SHOW_GLOW = ${showGlow ? "true" : "false"};
  const SHOW_BORDER = ${showBorder ? "true" : "false"};
  const SHOW_CURSOR = ${showCursor ? "true" : "false"};
  const BUSY_CURSOR = ${busyCursor ? "true" : "false"};

  window.__agentBlockInput = ${resolvedBlockInput ? "true" : "false"};
  window.__agentLabel = DEFAULT_LABEL;
  window.__agentTakeover = true;
  window.__agentAllowInput = false;

  if (window.__agentOverlayInstalled && window.__agentOverlayVariant === VARIANT && document.getElementById('__agent_overlay_host')) {
    window.__agentSetState && window.__agentSetState('working', DEFAULT_LABEL);
    return;
  }

  document.getElementById('__agent_overlay_host')?.remove();
  document.getElementById('__agent_cursor_style')?.remove();

  window.__agentOverlayInstalled = true;
  window.__agentOverlayVariant = VARIANT;

  if (!window.__agentBlockerBound) {
    window.__agentBlockerBound = true;
    const BLOCKED = [
      'pointerdown','pointerup','pointermove','pointerover','pointerout','pointerenter','pointerleave',
      'mousedown','mouseup','mousemove','mouseover','mouseout','mouseenter','mouseleave',
      'click','dblclick','auxclick','contextmenu','wheel',
      'touchstart','touchmove','touchend','touchcancel',
      'keydown','keyup','keypress','beforeinput','input','compositionstart','compositionend',
      'dragstart','drag','dragend','dragenter','dragleave','dragover','drop','selectstart','submit','reset'
    ];
    const blocker = (event) => {
      if (!window.__agentTakeover || !window.__agentBlockInput || window.__agentAllowInput) return;
      if (!event.isTrusted) return;
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
      if (path.some((node) => node && node.id === '__agent_overlay_host')) return;
      event.stopImmediatePropagation();
      event.preventDefault();
    };
    for (const type of BLOCKED) window.addEventListener(type, blocker, true);
  }

  const host = document.createElement('div');
  host.id = '__agent_overlay_host';
  host.dataset.variant = VARIANT;
  host.setAttribute('aria-live', 'polite');
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';

  const root = host.attachShadow({ mode: 'open' });
  const sheet = document.createElement('style');
  sheet.textContent = ${JSON.stringify(OVERLAY_CSS)};
  root.appendChild(sheet);

  if (SHOW_GLOW) {
    const glow = document.createElement('div');
    glow.className = 'glow';
    const ring = document.createElement('div');
    ring.className = 'ring';
    root.append(glow, ring);
  } else if (SHOW_BORDER) {
    const border = document.createElement('div');
    border.className = 'hairline-border';
    root.appendChild(border);
  }

  let cursorNode = null;
  if (SHOW_CURSOR) {
    cursorNode = document.createElement('div');
    cursorNode.className = 'agent-cursor';
    const startX = Math.round((window.innerWidth || 1280) * 0.5);
    cursorNode.style.transform = 'translate3d(' + startX + 'px,74px,0)';
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', '28');
    svg.setAttribute('height', '28');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('shape-rendering', 'geometricPrecision');
    const pathEl = document.createElementNS(svgNS, 'path');
    pathEl.setAttribute('d', 'M3.5 2.5L19.5 10.8L12.4 13.0L9.4 20.2L3.5 2.5Z');
    pathEl.setAttribute('fill', '#0b0b0f');
    pathEl.setAttribute('stroke', '#f3eef8');
    pathEl.setAttribute('stroke-width', '1.65');
    pathEl.setAttribute('stroke-linejoin', 'miter');
    pathEl.setAttribute('stroke-miterlimit', '4');
    const accentEl = document.createElementNS(svgNS, 'path');
    accentEl.setAttribute('d', 'M5.8 5.2L15.6 10.3L11.2 11.7L9.3 16.3L5.8 5.2Z');
    accentEl.setAttribute('fill', 'none');
    accentEl.setAttribute('stroke', '#9277b0');
    accentEl.setAttribute('stroke-width', '1.1');
    accentEl.setAttribute('stroke-linejoin', 'miter');
    svg.append(pathEl, accentEl);
    const cRing = document.createElement('span');
    cRing.className = 'cursor-ring';
    cursorNode.append(svg, cRing);
    root.appendChild(cursorNode);
  }

  const pill = document.createElement('div');
  pill.className = 'pill';
  pill.dataset.state = 'working';
  pill.setAttribute('role', 'status');

  const pillLeft = document.createElement('div');
  pillLeft.className = 'pill-left';
  const dot = document.createElement('span');
  dot.className = 'dot';
  pillLeft.appendChild(dot);
  pill.appendChild(pillLeft);

  const labelNode = document.createElement('span');
  labelNode.className = 'label';
  labelNode.textContent = DEFAULT_LABEL;
  pill.appendChild(labelNode);

  const makeSvgIcon = (kind) => {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('width', '10');
    svg.setAttribute('height', '10');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'currentColor');
    if (kind === 'pause') {
      const r1 = document.createElementNS(svgNS, 'rect');
      r1.setAttribute('x', '5.5'); r1.setAttribute('y', '4.5'); r1.setAttribute('width', '4.5'); r1.setAttribute('height', '15'); r1.setAttribute('rx', '1.6');
      const r2 = document.createElementNS(svgNS, 'rect');
      r2.setAttribute('x', '14'); r2.setAttribute('y', '4.5'); r2.setAttribute('width', '4.5'); r2.setAttribute('height', '15'); r2.setAttribute('rx', '1.6');
      svg.append(r1, r2);
    } else if (kind === 'play') {
      const p = document.createElementNS(svgNS, 'path');
      p.setAttribute('d', 'M7.5 5.2C7.5 4.4 8.4 3.9 9.1 4.3L19.1 10.6C19.8 11.0 19.8 12.0 19.1 12.4L9.1 18.7C8.4 19.1 7.5 18.6 7.5 17.8V5.2Z');
      svg.appendChild(p);
    } else {
      const r = document.createElementNS(svgNS, 'rect');
      r.setAttribute('x', '5.5'); r.setAttribute('y', '5.5'); r.setAttribute('width', '13'); r.setAttribute('height', '13'); r.setAttribute('rx', '3');
      svg.appendChild(r);
    }
    return svg;
  };

  const actionsSlot = document.createElement('div');
  actionsSlot.className = 'pill-actions';
  const pauseBtn = document.createElement('button');
  pauseBtn.className = 'icon-btn pause';
  pauseBtn.type = 'button';
  pauseBtn.title = PAUSE_LABEL;
  pauseBtn.setAttribute('aria-label', PAUSE_LABEL);
  pauseBtn.appendChild(makeSvgIcon('pause'));

  const stopBtn = document.createElement('button');
  stopBtn.className = 'icon-btn stop';
  stopBtn.type = 'button';
  stopBtn.title = 'Stop';
  stopBtn.setAttribute('aria-label', 'Stop');
  stopBtn.appendChild(makeSvgIcon('stop'));
  actionsSlot.append(pauseBtn, stopBtn);
  pill.appendChild(actionsSlot);

  root.appendChild(pill);

  const style = document.createElement('style');
  style.id = '__agent_cursor_style';
  style.textContent = BUSY_CURSOR
    ? 'html, body, body * { cursor: progress !important; }'
    : '';

  let cursorFadeTimer = null;
  window.__agentMoveCursor = (x, y, clicking = false) => {
    if (!cursorNode) return;
    clearTimeout(cursorFadeTimer);
    cursorNode.hidden = false;
    cursorNode.classList.add('active');
    cursorNode.style.transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)';
    if (clicking) {
      cursorNode.classList.remove('clicking');
      void cursorNode.offsetWidth;
      cursorNode.classList.add('clicking');
      cursorFadeTimer = setTimeout(() => {
        cursorNode && cursorNode.classList.remove('active');
      }, 650);
    }
  };

  const send = (message) => {
    try {
      if (typeof window.__agentControl === 'function') {
        window.__agentControl(JSON.stringify(message));
      }
    } catch {
      /* binding unavailable */
    }
  };

  for (const evt of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
    pill.addEventListener(evt, (event) => event.stopPropagation());
  }

  pauseBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    const willPause = pill.dataset.state !== 'paused';
    window.__agentSetState && window.__agentSetState(willPause ? 'paused' : 'working', willPause ? 'Paused' : DEFAULT_LABEL);
    send({ type: 'toggle' });
  });
  stopBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    send({ type: 'stop' });
    window.__agentTakeover = false;
    window.__agentAllowInput = false;
    host.remove();
    style.remove();
    window.__agentOverlayInstalled = false;
  });

  window.__agentSetState = (state, message) => {
    pill.dataset.state = state;
    if (state === 'paused') {
      labelNode.textContent = message || 'Paused';
      pauseBtn.replaceChildren(makeSvgIcon('play'));
      pauseBtn.title = RESUME_LABEL;
      pauseBtn.setAttribute('aria-label', RESUME_LABEL);
      pauseBtn.hidden = false;
      stopBtn.hidden = false;
      if (cursorNode) cursorNode.hidden = true;
      style.textContent = '';
    } else if (state === 'done') {
      labelNode.textContent = message || 'Done';
      pauseBtn.hidden = true;
      stopBtn.hidden = true;
      window.__agentTakeover = false;
      if (cursorNode) cursorNode.hidden = true;
      style.textContent = '';
    } else if (state === 'stopped') {
      labelNode.textContent = message || 'Stopped';
      pauseBtn.hidden = true;
      stopBtn.hidden = true;
      window.__agentTakeover = false;
      if (cursorNode) cursorNode.hidden = true;
      style.textContent = '';
    } else {
      labelNode.textContent = message || window.__agentLabel || DEFAULT_LABEL;
      pauseBtn.replaceChildren(makeSvgIcon('pause'));
      pauseBtn.title = PAUSE_LABEL;
      pauseBtn.setAttribute('aria-label', PAUSE_LABEL);
      pauseBtn.hidden = false;
      stopBtn.hidden = false;
      window.__agentTakeover = true;
      style.textContent = BUSY_CURSOR
        ? 'html, body, body * { cursor: progress !important; }'
        : '';
    }
  };

  (document.documentElement || document.body).appendChild(host);
  (document.documentElement || document.body).appendChild(style);
  window.__agentSetState('working', DEFAULT_LABEL);
})();
`;
}

export const OVERLAY_REMOVE_SCRIPT = String.raw`
(() => {
  window.__agentTakeover = false;
  window.__agentAllowInput = false;
  document.getElementById('__agent_overlay_host')?.remove();
  document.getElementById('__agent_cursor_style')?.remove();
  window.__agentOverlayInstalled = false;
  window.__agentOverlayVariant = null;
})();
`;
