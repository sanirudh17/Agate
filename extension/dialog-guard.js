/**
 * Agate dialog guard (runs in the page's MAIN world at document_start).
 *
 * A native alert/confirm/prompt freezes the page's JavaScript, so an agent that clicks a button
 * which opens one would wedge the whole tab (and every later command). While the agent is acting
 * on this page (content.js stamps data-agate-agent on the top document), dialogs that the agent's
 * own synthetic clicks trigger are answered without blocking and reported back to the agent:
 *   alert   -> acknowledged
 *   confirm -> dismissed by default (safe for "Delete everything?"), accepted when the agent
 *              passed dialog:"accept"
 *   prompt  -> dismissed by default, or accepted with data-agate-prompt / the default value
 * Dialogs the human triggers (a real, trusted gesture) always behave natively.
 *
 * Same-origin child windows (about:blank / srcdoc iframes a page creates and calls into at once)
 * get the guard the moment the page reaches into them, before any content script could run there.
 */
(() => {
  if (window.__agateDialogGuard) return;

  const ACTIVE_MS = 20000;
  // Cross-origin frames cannot read the top document's stamp: the parent's guard forwards it by
  // message. A forwarded stamp can only dismiss a dialog, never accept one.
  let forwardedStamp = 0;
  let crossOriginTop = false;
  try {
    void window.top.document;
  } catch {
    crossOriginTop = true;
  }

  // The agent's stamp lives on the top document; fall back to this frame when the top is cross-origin.
  function stampRoot(win) {
    try {
      const top = win.top.document.documentElement;
      if (top) return top;
    } catch {
      /* cross-origin top */
    }
    return win.document.documentElement;
  }

  function install(win) {
    try {
      if (!win || win.__agateDialogGuard) return;
      win.__agateDialogGuard = true;
    } catch {
      return; // cross-origin: not ours to patch
    }
    const native = { alert: win.alert, confirm: win.confirm, prompt: win.prompt };

    const agentOwnsDialog = () => {
      const stamp = Math.max(Number(stampRoot(win)?.getAttribute("data-agate-agent") || 0), win === window ? forwardedStamp : 0);
      if (!stamp || Date.now() - stamp > ACTIVE_MS) return false;
      // A real user gesture in the last few seconds means the human opened this dialog.
      if (win.navigator.userActivation?.isActive || window.navigator.userActivation?.isActive) return false;
      return true;
    };
    const policy = () =>
      !(win === window && crossOriginTop) && stampRoot(win)?.getAttribute("data-agate-dialog") === "accept" ? "accept" : "dismiss";
    const report = (type, message, result) => {
      try {
        const detail = JSON.stringify({ type, message: String(message ?? "").slice(0, 500), result, at: Date.now() });
        if (win === window && crossOriginTop) {
          window.parent.postMessage({ __agate: "dialog", detail }, "*");
          return;
        }
        // Reported on the top window, where content.js listens.
        let target = window;
        try {
          if (win.top.document) target = win.top;
        } catch {
          /* cross-origin top: report locally */
        }
        target.dispatchEvent(new CustomEvent("agate:dialog", { detail }));
      } catch {
        /* never break the page */
      }
    };

    win.alert = function agateAlert(message) {
      if (!agentOwnsDialog()) return native.alert.apply(this, arguments);
      report("alert", message, "acknowledged");
      return undefined;
    };
    win.confirm = function agateConfirm(message) {
      if (!agentOwnsDialog()) return native.confirm.apply(this, arguments);
      const accept = policy() === "accept";
      report("confirm", message, accept ? "accepted" : "dismissed");
      return accept;
    };
    win.prompt = function agatePrompt(message, defaultValue) {
      if (!agentOwnsDialog()) return native.prompt.apply(this, arguments);
      const accept = policy() === "accept";
      const answer = stampRoot(win)?.getAttribute("data-agate-prompt");
      report("prompt", message, accept ? "accepted" : "dismissed");
      return accept ? String(answer ?? defaultValue ?? "") : null;
    };
  }

  install(window);

  // Forward the agent's stamp to child frames (they may be cross-origin), and relay their dialog
  // reports up to the top window.
  const isChild = (src) => {
    for (let i = 0; i < window.frames.length; i++) if (window.frames[i] === src) return true;
    return false;
  };
  const forwardStamp = () => {
    for (let i = 0; i < window.frames.length; i++) {
      try {
        window.frames[i].postMessage({ __agate: "stamp" }, "*");
      } catch {
        /* frame gone */
      }
    }
  };
  window.addEventListener(
    "message",
    (e) => {
      const d = e.data;
      if (!d || typeof d !== "object" || typeof d.__agate !== "string") return;
      if (d.__agate === "stamp" && e.source === window.parent && window.parent !== window) {
        forwardedStamp = Date.now();
        forwardStamp();
        e.stopImmediatePropagation();
      } else if (d.__agate === "dialog" && typeof d.detail === "string" && isChild(e.source)) {
        if (window.top === window) window.dispatchEvent(new CustomEvent("agate:dialog", { detail: d.detail }));
        else window.parent.postMessage({ __agate: "dialog", detail: d.detail }, "*");
        e.stopImmediatePropagation();
      }
    },
    true,
  );
  // content.js fires this synchronously as it stamps, before the agent's action runs.
  if (window.top === window) window.addEventListener("agate:stamp", forwardStamp, true);

  // Guard same-origin child windows as soon as the page touches them.
  for (const Ctor of [window.HTMLIFrameElement, window.HTMLFrameElement, window.HTMLObjectElement]) {
    const desc = Ctor && Object.getOwnPropertyDescriptor(Ctor.prototype, "contentWindow");
    if (!desc?.get) continue;
    Object.defineProperty(Ctor.prototype, "contentWindow", {
      ...desc,
      get() {
        const w = desc.get.call(this);
        if (w) install(w);
        return w;
      },
    });
  }
})();
