import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PROVIDER_SPECS = [
  {
    id: "opencode",
    name: "OpenCode",
    protocol: "acp",
    binaries: ["opencode"],
    acpArgs: ["acp"],
    defaultModel: "opencode/deepseek-v4.1-flash-free",
    fallbackModels: [
      { id: "opencode/deepseek-v4.1-flash-free", label: "deepseek-v4.1-flash-free", badge: "Free · Fast" },
      { id: "opencode/flint-40b-free", label: "flint-40b-free", badge: "Free" },
      { id: "opencode/big-pickle", label: "big-pickle", badge: "OpenCode" },
    ],
    installHint: "npm i -g opencode-ai",
  },
  {
    id: "antigravity",
    name: "Antigravity",
    protocol: "acp",
    binaries: ["agy", "antigravity"],
    acpArgs: ["acp"],
    // The models `agy acp` offers (Gemini 3.8 Flash is gone; asking for a missing model silently
    // ran Gemini 4 Neon at high effort). Hydrogen at low effort decides fastest.
    defaultModel: "gemini-4-hydrogen",
    fallbackModels: [
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", badge: "Fast" },
      { id: "gemini-4-neon", label: "Gemini 4 Neon", badge: "ACP" },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", badge: "ACP" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", badge: "ACP" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", badge: "ACP" },
      { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)", badge: "ACP" },
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", badge: "Deep" },
    ],
    installHint: "Install Antigravity CLI (agy)",
  },
  {
    id: "claude",
    name: "Claude Code",
    protocol: "cli",
    binaries: ["claude"],
    defaultModel: "sonnet",
    fallbackModels: [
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
    binaries: ["codex"],
    defaultModel: "gpt-6.2-sol",
    fallbackModels: [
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
    binaries: ["pi"],
    defaultModel: "default",
    fallbackModels: [
      { id: "default", label: "Pi Default", badge: "CLI" },
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", badge: "Pi" },
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", badge: "Pi" },
    ],
    installHint: "npm i -g @mariozechner/pi-coding-agent",
  },
  {
    id: "grok",
    name: "Grok CLI",
    protocol: "cli",
    binaries: ["grok"],
    defaultModel: "grok-4",
    fallbackModels: [
      { id: "grok-4", label: "Grok 4", badge: "Default" },
      { id: "grok-3", label: "Grok 3", badge: "Balanced" },
      { id: "grok-3-mini", label: "Grok 3 Mini", badge: "Fast" },
    ],
    installHint: "npm i -g @vibe-kit/grok-cli",
  },
];

export function getProviderSpec(providerId) {
  return PROVIDER_SPECS.find((p) => p.id === providerId) ?? PROVIDER_SPECS[0];
}

async function resolveBinary(names) {
  const isWin = process.platform === "win32";
  const locator = isWin ? "where.exe" : "which";
  // `where`/`which` exit 1 when the name is not found. A timeout (a busy machine, a slow PATH drive)
  // says nothing: try once more with longer, so an installed agent is never reported missing and the
  // bridge never silently switches to another provider.
  const locate = async (name) => {
    try {
      return await execFileAsync(locator, [name], { timeout: 2500, windowsHide: true });
    } catch (err) {
      if (err?.code === 1) throw err;
      return execFileAsync(locator, [name], { timeout: 10000, windowsHide: true });
    }
  };
  for (const name of names) {
    try {
      const { stdout } = await locate(name);
      const lines = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length) {
        // On Windows prefer .exe/.cmd/.ps1 if present
        const best = lines.find((l) => /\.(exe|cmd|bat|ps1)$/i.test(l)) ?? lines[0];
        return { command: name, binaryPath: best };
      }
    } catch {
      /* not installed */
    }
  }
  return null;
}

/** Read the model the user has enabled in Codex's own config (`~/.codex/config.toml`). */
async function probeCodexConfigModel() {
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  try {
    const text = await readFile(join(codexHome, "config.toml"), "utf8");
    const match = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

function prettyModelLabel(id) {
  return String(id)
    .replace(/^gpt-/i, "GPT-")
    .replace(/-/g, " ")
    .replace(/\b([a-z])/g, (c) => c.toUpperCase());
}

async function probeOpenCodeModels(command = "opencode") {  try {
    const isWin = process.platform === "win32";
    const { stdout } = isWin
      ? await execFileAsync("cmd.exe", ["/d", "/s", "/c", `${command} models`], {
          timeout: 8000,
          windowsHide: true,
        })
      : await execFileAsync(command, ["models"], { timeout: 8000 });
    const raw = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[a-z0-9._-]+\/[a-z0-9._:@/-]+$/i.test(line));
    if (!raw.length) return null;

    // Sort free & opencode/* models first for instant accessibility
    const score = (id) => {
      if (id === "opencode/deepseek-v4.1-flash-free") return 0;
      if (id === "opencode/flint-40b-free") return 1;
      if (id.startsWith("opencode/") && /-free$/i.test(id)) return 2;
      if (id.startsWith("opencode/")) return 3;
      if (/-free$/i.test(id)) return 4;
      return 5;
    };
    const sorted = [...new Set(raw)].sort((a, b) => score(a) - score(b) || a.localeCompare(b));
    return sorted.map((id) => ({
      id,
      label: id.includes("/") ? id.split("/").slice(1).join("/") : id,
      badge: /-free$/i.test(id) ? "Free" : id.split("/")[0],
    }));
  } catch {
    return null;
  }
}

/**
 * Auto-detect all installed local agent CLIs & dynamically discover available models
 * (inspired by pingdotgg/t3code's BYOS provider & ACP model registry).
 */
export async function discoverProviders({ probeModels = true, dynamicModelsByProvider = {} } = {}) {
  const results = await Promise.all(
    PROVIDER_SPECS.map(async (spec) => {
      const found = await resolveBinary(spec.binaries);
      let models = spec.fallbackModels.map((m) => ({ ...m }));
      let modelsProbed = false;

      if (found && probeModels && spec.id === "opencode") {
        const discovered = await probeOpenCodeModels(found.command);
        if (discovered?.length) {
          modelsProbed = true;
          // Ensure default fallback free models stay merged if not returned
          const seen = new Set(discovered.map((m) => m.id));
          const extra = spec.fallbackModels.filter((m) => !seen.has(m.id));
          models = [...discovered, ...extra];
        }
      }

      // Codex: honor the model the user has actually enabled in ~/.codex/config.toml
      // (e.g. GPT-6.x), and surface it first so the picker never offers a retired series.
      if (found && spec.id === "codex") {
        const configured = await probeCodexConfigModel();
        if (configured) {
          const known = models.find((m) => m.id === configured);
          models = known
            ? [known, ...models.filter((m) => m.id !== configured)]
            : [{ id: configured, label: prettyModelLabel(configured), badge: "Configured" }, ...models];
        }
      }

      const liveDynamic = dynamicModelsByProvider[spec.id];
      if (Array.isArray(liveDynamic) && liveDynamic.length) {
        const seen = new Set();
        const merged = [];
        for (const m of [...liveDynamic, ...models]) {
          if (!m?.id || seen.has(m.id)) continue;
          seen.add(m.id);
          merged.push({ id: m.id, label: m.label || m.id, badge: m.badge || "ACP" });
        }
        models = merged;
      }

      return {
        id: spec.id,
        name: spec.name,
        protocol: spec.protocol,
        installed: Boolean(found),
        command: found?.command ?? spec.binaries[0],
        binaryPath: found?.binaryPath ?? null,
        defaultModel: models[0]?.id ?? spec.defaultModel,
        efforts: ["low", "medium", "high", "xhigh"],
        models,
        modelsProbed,
        installHint: spec.installHint,
      };
    }),
  );

  // Installed providers first, preserving spec priority
  return results.sort((a, b) => Number(b.installed) - Number(a.installed));
}
