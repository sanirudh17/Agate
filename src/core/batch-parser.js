/**
 * Parses batch scripts in EITHER JSON array format OR
 * line-oriented format (zero JSON escaping headaches in Bash/PowerShell):
 *
 *   click @e10
 *   fill @e11 "Ana Ruiz"
 *   select @e12 Clients
 *   find role button click --name Save
 *   notes append "Save button commits immediately"
 */

export function tokenizeBatchLine(line) {
  const tokens = [];
  let cur = "";
  let quote = null;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      cur += ch === "n" ? "\n" : ch === "t" ? "\t" : ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote === '"') {
      const next = line[i + 1];
      if (next === '"' || next === "\\" || next === "n" || next === "t") {
        escaped = true;
        continue;
      }
      // Preserve literal Windows backslashes like "C:\Users\alice"
      cur += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    if (ch === "#" && cur.length === 0 && tokens.length === 0) break;
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

/**
 * Parse a batch input string (either JSON array or line-oriented commands)
 * into an array of step tuples `[cmd, ...args]`.
 */
export function parseBatchInput(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw new Error("Batch JSON must be an array of steps");
    return parsed;
  }

  const steps = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const tokens = tokenizeBatchLine(line);
    if (tokens.length > 0) steps.push(tokens);
  }
  return steps;
}
