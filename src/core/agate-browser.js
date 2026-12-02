/**
 * Which browser has the Agate extension? Remembered from the last relay connection, or found by
 * reading each browser profile's preferences for this repo's unpacked extension folder.
 * Used so Agate wakes the right browser instead of guessing Chrome.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STATE_FILE = join(homedir(), ".agate", "relay-browser.json");
const EXTENSION_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "extension");

const LOCAL = process.env.LOCALAPPDATA || "";
const USER_DATA = {
  chrome: join(LOCAL, "Google", "Chrome", "User Data"),
  edge: join(LOCAL, "Microsoft", "Edge", "User Data"),
  brave: join(LOCAL, "BraveSoftware", "Brave-Browser", "User Data"),
  vivaldi: join(LOCAL, "Vivaldi", "User Data"),
};

export function rememberRelayBrowser(browser) {
  if (!browser) return;
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify({ browser, at: Date.now() }));
  } catch {
    /* best effort */
  }
}

export function recalledRelayBrowser() {
  try {
    return String(JSON.parse(readFileSync(STATE_FILE, "utf8")).browser || "") || "";
  } catch {
    return "";
  }
}

let detectedCache = null;
/** Browsers whose profile preferences mention this repo's unpacked Agate extension folder. */
export function detectAgateBrowsers() {
  if (detectedCache) return detectedCache;
  const needle = JSON.stringify(EXTENSION_DIR).slice(1, -1).toLowerCase(); // as stored in JSON
  const found = [];
  for (const [browser, dir] of Object.entries(USER_DATA)) {
    if (!LOCAL || !existsSync(dir)) continue;
    let profiles = [];
    try {
      profiles = readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && (d.name === "Default" || /^Profile \d+$/.test(d.name)))
        .map((d) => d.name);
    } catch {
      continue;
    }
    const hit = profiles.some((p) =>
      ["Secure Preferences", "Preferences"].some((f) => {
        try {
          return readFileSync(join(dir, p, f), "utf8").toLowerCase().includes(needle);
        } catch {
          return false;
        }
      }),
    );
    if (hit) found.push(browser);
  }
  detectedCache = found;
  return found;
}

/** Best guess for the browser to wake when none is connected. */
export function preferredAgateBrowser(fallback = "chrome") {
  return recalledRelayBrowser() || detectAgateBrowsers()[0] || fallback;
}
