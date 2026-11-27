import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const NOTES_DIR = join(homedir(), ".agate", "notes");
const MAX_NOTE_CHARS = 4000;

export function hostKeyFromUrl(raw) {
  const input = String(raw ?? "").trim();
  if (!input) return "";
  try {
    const parsed = /^https?:\/\//i.test(input) ? new URL(input) : new URL(`https://${input}`);
    return parsed.hostname.replace(/^www\./i, "").toLowerCase().replace(/[^a-z0-9.-]/g, "_");
  } catch {
    return input.toLowerCase().replace(/[^a-z0-9.-]/g, "_").slice(0, 80);
  }
}

function notePath(urlOrHost, dir = NOTES_DIR) {
  const key = hostKeyFromUrl(urlOrHost);
  if (!key) throw new Error("Invalid site or URL for notes");
  return { key, path: join(dir, `${key}.md`) };
}

export async function getSiteNote(urlOrHost, { dir = NOTES_DIR } = {}) {
  const key = hostKeyFromUrl(urlOrHost);
  if (!key) return null;
  const file = join(dir, `${key}.md`);
  if (!existsSync(file)) return null;
  try {
    const text = (await readFile(file, "utf8")).trim();
    return text ? { host: key, text } : null;
  } catch {
    return null;
  }
}

export async function appendSiteNote(urlOrHost, entry, { dir = NOTES_DIR } = {}) {
  const line = String(entry ?? "").trim();
  if (!line) throw new Error("Note text cannot be empty");
  const { key, path } = notePath(urlOrHost, dir);
  await mkdir(dir, { recursive: true });
  const existing = existsSync(path) ? await readFile(path, "utf8") : "";
  const lines = existing
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const bullet = line.startsWith("-") ? line : `- ${line}`;
  if (!lines.includes(bullet)) lines.push(bullet);
  const content = `${lines.join("\n").slice(-MAX_NOTE_CHARS)}\n`;
  await writeFile(path, content, "utf8");
  return { ok: true, host: key, text: content.trim(), path };
}

export async function setSiteNote(urlOrHost, text, { dir = NOTES_DIR } = {}) {
  const { key, path } = notePath(urlOrHost, dir);
  await mkdir(dir, { recursive: true });
  const clean = String(text ?? "").trim().slice(0, MAX_NOTE_CHARS);
  await writeFile(path, clean ? `${clean}\n` : "", "utf8");
  return { ok: true, host: key, text: clean, path };
}

export async function listSiteNotes({ dir = NOTES_DIR } = {}) {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir);
  const out = [];
  for (const name of entries) {
    if (!name.endsWith(".md")) continue;
    const host = name.slice(0, -3);
    const text = (await readFile(join(dir, name), "utf8")).trim();
    if (text) out.push({ host, lines: text.split(/\r?\n/).length, preview: text.slice(0, 160) });
  }
  return out;
}
