/**
 * Smart field readback verification.
 * Understands formatted phone/card/date/number/email/rich fields, maxlength
 * truncation, and secret/password fields (verifying length without leaking text).
 */

export const SECRET_AUTOCOMPLETE = new Set([
  "current-password",
  "new-password",
  "one-time-code",
  "cc-csc",
  "cc-number",
]);

const MASKED_RE = /^[•●*·▪]+$/;
const squash = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const digits = (s) => String(s ?? "").replace(/\D+/g, "");
const alnum = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

function dateGroups(s) {
  const parts = String(s ?? "").match(/\d+/g);
  if (!parts || parts.length < 3) return "";
  return parts
    .map((p) => String(Number(p)))
    .sort()
    .join("-");
}

export function classifyFieldKind(read = {}) {
  const type = String(read.type ?? "").toLowerCase();
  const ac = String(read.autocomplete ?? "").toLowerCase().split(/\s+/);
  const hint = String(read.hint ?? "").toLowerCase();
  if (read.secret || type === "password" || ac.some((w) => SECRET_AUTOCOMPLETE.has(w))) {
    return "password";
  }
  if (read.rich || read.isContentEditable) return "rich";
  if (type === "email" || /\bemail\b/.test(hint)) return "email";
  if (type === "tel" || /\b(phone|tel|mobile)\b/.test(hint)) return "phone";
  if (/\b(card|cc-num|credit|debit)\b/.test(hint)) return "card";
  if (type === "date" || type === "datetime-local" || type === "month" || type === "time" || /\bdate\b/.test(hint)) {
    return "date";
  }
  if (type === "number" || type === "range") return "number";
  return "text";
}

function judgeSecret(read, wanted) {
  const heldLen = typeof read.length === "number" ? read.length : typeof read.value === "string" ? read.value.length : null;
  const wantLen = String(wanted ?? "").length;
  if (heldLen === null) return { status: "unverified", kind: "password", reason: "its length can't be read back", held: null };
  if (heldLen === wantLen) return { status: "ok", kind: "password", reason: null, held: null };
  if (heldLen === 0) return { status: "did_not_commit", kind: "password", reason: "it is empty after typing", held: null };
  if (read.maxLength > 0 && heldLen === read.maxLength && heldLen < wantLen) {
    return { status: "did_not_commit", kind: "password", reason: `its maxlength cut it to ${read.maxLength} characters`, held: null };
  }
  return { status: "did_not_commit", kind: "password", reason: `it holds ${heldLen} characters, not ${wantLen}`, held: null };
}

/**
 * Compare a field's post-input readback state against the intended value.
 * @returns {{ status: "ok"|"did_not_commit"|"unverified", kind: string, reason: string|null, held: string|null }}
 */
export function judgeReadback(read, wantedText) {
  const wanted = String(wantedText ?? "");
  const kind = classifyFieldKind(read);
  if (kind === "password") return judgeSecret(read, wanted);

  const held = read?.value ?? null;
  if (held === null || held === undefined) {
    return { status: "unverified", kind, reason: "its value can't be read back", held: null };
  }
  const heldStr = String(held);
  const shown = heldStr.length > 80 ? `${heldStr.slice(0, 80)}…` : heldStr;
  const maxLen = typeof read.maxLength === "number" ? read.maxLength : -1;
  const truncated = maxLen > 0 && heldStr.length === maxLen && heldStr.length < wanted.length;

  if (heldStr === wanted || squash(heldStr) === squash(wanted)) {
    return { status: "ok", kind, reason: null, held: shown };
  }
  if (heldStr === "" && wanted !== "") {
    return { status: "did_not_commit", kind, reason: "it is empty after typing", held: "" };
  }
  if (MASKED_RE.test(heldStr) && heldStr.length === wanted.length) {
    return { status: "ok", kind, reason: "the field masks what it holds", held: shown };
  }
  if (truncated && (wanted.startsWith(heldStr) || digits(wanted).startsWith(digits(heldStr)))) {
    return { status: "did_not_commit", kind, reason: `its maxlength cut it to ${maxLen} characters`, held: shown };
  }
  if ((kind === "card" || kind === "phone") && digits(wanted) !== "") {
    if (digits(heldStr) === digits(wanted)) {
      return { status: "ok", kind, reason: "the field formatted it", held: shown };
    }
    if (digits(wanted).startsWith(digits(heldStr))) {
      return {
        status: "did_not_commit",
        kind,
        reason: `it kept only ${digits(heldStr).length} of ${digits(wanted).length} digits`,
        held: shown,
      };
    }
  }
  if (kind === "date" && dateGroups(heldStr) !== "" && dateGroups(heldStr) === dateGroups(wanted)) {
    return { status: "ok", kind, reason: "the field formatted the date", held: shown };
  }
  if (kind === "number" && heldStr.trim() !== "" && Number.isFinite(Number(heldStr)) && Number(heldStr) === Number(wanted)) {
    return { status: "ok", kind, reason: null, held: shown };
  }
  if (kind === "email" && heldStr.trim().toLowerCase() === wanted.trim().toLowerCase()) {
    return { status: "ok", kind, reason: null, held: shown };
  }
  if (kind === "rich" && squash(heldStr).includes(squash(wanted))) {
    return { status: "ok", kind, reason: null, held: shown };
  }
  if (read.combo === "typeahead" && heldStr.toLowerCase().startsWith(wanted.toLowerCase())) {
    return { status: "ok", kind, reason: "the field completed it", held: shown };
  }
  if (alnum(heldStr) !== "" && alnum(heldStr) === alnum(wanted)) {
    return { status: "ok", kind, reason: "the field formatted it", held: shown };
  }
  return { status: "did_not_commit", kind, reason: `it holds "${shown}"`, held: shown };
}
