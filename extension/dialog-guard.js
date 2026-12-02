/**
 * Agate dialog guard (runs in the page's MAIN world at document_start).
 *
 * A native alert/confirm/prompt freezes the page's JavaScript, so an agent that clicks a button
 * which opens one would wedge the whole tab (and every later command). While the agent is acting
 * on this page (content.js stamps data-agate-agent), dialogs that the agent's own synthetic
 * clicks trigger are answered without blocking and reported back to the agent:
 *   alert   -> acknowledged
 *   confirm -> dismissed by default (safe for "Delete everything?"), accepted when the agent
 *              passed dialog:"accept"
 *   prompt  -> dismissed by default, or accepted with data-agate-prompt / the default value
 * Dialogs the human triggers (a real, trusted gesture) always behave natively.
 */
(() => {
  if (window.__agateDialogGuard) return;
  window.__agateDialogGuard = true;

  const ACTIVE_MS = 20000;
  const native = { alert: window.alert, confirm: window.confirm, prompt: window.prompt };
  const root = () => document.documentElement;

  function agentOwnsDialog() {
    const stamp = Number(root()?.getAttribute("data-agate-agent") || 0);
    if (!stamp || Date.now() - stamp > ACTIVE_MS) return false;
    // A real user gesture in the last few seconds means the human opened this dialog.
    if (navigator.userActivation?.isActive) return false;
    return true;
  }

  function policy() {
    return root()?.getAttribute("data-agate-dialog") === "accept" ? "accept" : "dismiss";
  }

  function report(type, message, result) {
    try {
      window.dispatchEvent(
        new CustomEvent("agate:dialog", {
          detail: JSON.stringify({ type, message: String(message ?? "").slice(0, 500), result, at: Date.now() }),
        }),
      );
    } catch {
      /* never break the page */
    }
  }

  window.alert = function agateAlert(message) {
    if (!agentOwnsDialog()) return native.alert.apply(this, arguments);
    report("alert", message, "acknowledged");
    return undefined;
  };

  window.confirm = function agateConfirm(message) {
    if (!agentOwnsDialog()) return native.confirm.apply(this, arguments);
    const accept = policy() === "accept";
    report("confirm", message, accept ? "accepted" : "dismissed");
    return accept;
  };

  window.prompt = function agatePrompt(message, defaultValue) {
    if (!agentOwnsDialog()) return native.prompt.apply(this, arguments);
    const accept = policy() === "accept";
    const answer = root()?.getAttribute("data-agate-prompt");
    report("prompt", message, accept ? "accepted" : "dismissed");
    return accept ? String(answer ?? defaultValue ?? "") : null;
  };
})();
