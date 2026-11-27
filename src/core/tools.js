import { PermissionError, ToolError } from "./errors.js";

/**
 * Dependency-free JSON-schema subset validator for tool arguments.
 */
export function validateSchema(schema, value, path = "args") {
  const errors = [];

  const check = (s, v, p) => {
    if (!s) return;
    if (s.enum && !s.enum.includes(v)) {
      errors.push(`${p} must be one of ${s.enum.map((x) => JSON.stringify(x)).join(", ")}`);
      return;
    }
    switch (s.type) {
      case "object": {
        if (v === null || typeof v !== "object" || Array.isArray(v)) {
          errors.push(`${p} must be an object`);
          return;
        }
        for (const key of s.required ?? []) {
          if (!(key in v) || v[key] === undefined) errors.push(`${p}.${key} is required`);
        }
        for (const [key, sub] of Object.entries(s.properties ?? {})) {
          if (v[key] !== undefined) check(sub, v[key], `${p}.${key}`);
        }
        return;
      }
      case "array": {
        if (!Array.isArray(v)) {
          errors.push(`${p} must be an array`);
          return;
        }
        if (s.items) v.forEach((item, i) => check(s.items, item, `${p}[${i}]`));
        return;
      }
      case "string":
        if (typeof v !== "string") errors.push(`${p} must be a string`);
        else {
          if (s.minLength !== undefined && v.length < s.minLength) {
            errors.push(`${p} must be at least ${s.minLength} characters`);
          }
          if (s.pattern && !new RegExp(s.pattern).test(v)) errors.push(`${p} has an invalid format`);
        }
        return;
      case "integer":
        if (!Number.isInteger(v)) errors.push(`${p} must be an integer`);
        return;
      case "number":
        if (typeof v !== "number" || Number.isNaN(v)) errors.push(`${p} must be a number`);
        return;
      case "boolean":
        if (typeof v !== "boolean") errors.push(`${p} must be a boolean`);
        return;
      default:
        return;
    }
  };

  check(schema, value, path);
  return errors;
}

/**
 * Universal tool registry: owns schema validation, capability discovery,
 * checkpoint gating, and the OS-input permission gate.
 */
export class ToolRegistry {
  #tools = new Map();
  #allowOsInput;

  constructor({ allowOsInput = false, logger = console } = {}) {
    this.#allowOsInput = Boolean(allowOsInput);
    this.logger = logger;
  }

  get allowOsInput() {
    return this.#allowOsInput;
  }

  set allowOsInput(value) {
    this.#allowOsInput = Boolean(value);
  }

  register(tool) {
    if (!tool?.name || typeof tool.handler !== "function") {
      throw new Error("A tool needs a name and a handler");
    }
    if (this.#tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
    this.#tools.set(tool.name, {
      permission: "safe",
      input: { type: "object", properties: {} },
      ...tool,
    });
    return this;
  }

  registerAll(tools) {
    for (const tool of tools) this.register(tool);
    return this;
  }

  get(name) {
    return this.#tools.get(name);
  }

  list() {
    return [...this.#tools.values()].map(({ name, description, input, permission }) => ({
      name,
      description,
      input,
      permission,
    }));
  }

  /** Compact textual catalogue injected into brain decision prompts. */
  describe() {
    return this.list()
      .map((tool) => {
        const args = Object.entries(tool.input?.properties ?? {})
          .map(([key, schema]) => {
            const required = tool.input?.required?.includes(key) ? "" : "?";
            const typeLabel = schema.enum
              ? schema.enum.map((v) => JSON.stringify(v)).join("|")
              : (schema.type ?? "any");
            return `${key}${required}: ${typeLabel}`;
          })
          .join(", ");
        const gate = tool.permission === "os" ? " [requires --allow-os-input]" : "";
        return `- ${tool.name}(${args})${gate} — ${tool.description}`;
      })
      .join("\n");
  }

  async execute(name, args = {}, ctx = {}) {
    const tool = this.#tools.get(name);
    if (!tool) {
      throw new ToolError(
        `Unknown tool "${name}". Available: ${[...this.#tools.keys()].join(", ")}`,
        name,
      );
    }

    const errors = validateSchema(tool.input, args);
    if (errors.length) {
      throw new ToolError(`Invalid arguments for ${name}: ${errors.join("; ")}`, name);
    }

    if (tool.permission === "os" && !this.#allowOsInput) {
      throw new PermissionError(
        `Tool "${name}" controls the operating system and is disabled. Re-run with --allow-os-input to permit it.`,
      );
    }

    if (ctx.session) await ctx.session.checkpoint();

    return tool.handler(args, ctx);
  }
}
