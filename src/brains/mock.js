/**
 * Deterministic, offline planner used by unit tests and the real-Chrome smoke suite.
 * Supports batched form execution (1 turn to fill & submit + 1 turn to verify) or
 * step-by-step execution (`batch: false`) for pause/stop verification.
 */
export class MockBrain {
  name = "mock";

  #filled = new Set();
  #submitted = false;
  #clicked = new Set();
  #step = 0;

  constructor({ batch = true } = {}) {
    this.batch = batch;
  }

  reset() {
    this.#filled = new Set();
    this.#submitted = false;
    this.#clicked = new Set();
    this.#step = 0;
  }

  async decide({ task, perception, observation }) {
    const current = perception ?? observation;
    this.#step += 1;
    const elements = current?.elements ?? [];
    const text = current?.text ?? "";

    if (this.#submitted) {
      const success = findSuccess(text);
      if (success) {
        return {
          thought: "The page confirms the action completed.",
          done: true,
          summary: success,
        };
      }
      if (this.#step > 12) {
        return { thought: "No explicit confirmation appeared.", done: true, summary: "Submitted." };
      }
    }

    if (isReadTask(task) && !this.#submitted) {
      return {
        thought: "The task asks for information, so summarize the current page.",
        done: true,
        summary: summarizePage(current),
      };
    }

    if (this.batch) {
      const actions = [];
      for (const field of elements) {
        if (isTextField(field) && !this.#filled.has(field.id) && !hasValue(field)) {
          this.#filled.add(field.id);
          actions.push({
            tool: "page.type",
            args: { elementId: field.id, text: valueFor(field, task), clear: true },
          });
        }
      }
      for (const select of elements) {
        if (select.tag === "select" && !this.#filled.has(select.id) && isPlaceholderOption(select)) {
          const choice = chooseOption(select);
          if (choice) {
            this.#filled.add(select.id);
            actions.push({
              tool: "page.select",
              args: { elementId: select.id, value: choice.value },
            });
          }
        }
      }
      const consent = elements.find(
        (el) =>
          (el.type === "checkbox" || el.role === "checkbox") &&
          !el.checked &&
          !this.#clicked.has(el.id) &&
          /terms|agree|accept|consent|privacy/i.test(`${describe(el)} ${el.text}`),
      );
      if (consent) {
        this.#clicked.add(consent.id);
        actions.push({ tool: "page.click", args: { elementId: consent.id } });
      }
      if (!this.#submitted) {
        const submit = elements.find((el) => isSubmit(el) && !this.#clicked.has(el.id));
        if (submit) {
          this.#submitted = true;
          this.#clicked.add(submit.id);
          actions.push({ tool: "page.click", args: { elementId: submit.id } });
        }
      }
      if (actions.length > 0) {
        return {
          thought: `Batch-execute ${actions.length} form actions.`,
          actions,
        };
      }
    } else {
      const field = elements.find((el) => isTextField(el) && !this.#filled.has(el.id) && !hasValue(el));
      if (field) {
        this.#filled.add(field.id);
        return {
          thought: `Fill "${describe(field)}".`,
          action: { tool: "page.type", args: { elementId: field.id, text: valueFor(field, task), clear: true } },
        };
      }

      const select = elements.find(
        (el) => el.tag === "select" && !this.#filled.has(el.id) && isPlaceholderOption(el),
      );
      if (select) {
        const choice = chooseOption(select);
        if (choice) {
          this.#filled.add(select.id);
          return {
            thought: `Choose "${choice.text}" for "${describe(select)}".`,
            action: { tool: "page.select", args: { elementId: select.id, value: choice.value } },
          };
        }
      }

      const consent = elements.find(
        (el) =>
          (el.type === "checkbox" || el.role === "checkbox") &&
          !el.checked &&
          !this.#clicked.has(el.id) &&
          /terms|agree|accept|consent|privacy/i.test(`${describe(el)} ${el.text}`),
      );
      if (consent) {
        this.#clicked.add(consent.id);
        return {
          thought: `Accept "${describe(consent)}".`,
          action: { tool: "page.click", args: { elementId: consent.id } },
        };
      }

      if (!this.#submitted) {
        const submit = elements.find((el) => isSubmit(el) && !this.#clicked.has(el.id));
        if (submit) {
          this.#submitted = true;
          this.#clicked.add(submit.id);
          return {
            thought: `Submit via "${describe(submit)}".`,
            action: { tool: "page.click", args: { elementId: submit.id } },
          };
        }
      }
    }

    const target = matchNamedTarget(task, elements);
    if (target && !this.#clicked.has(target.id)) {
      this.#clicked.add(target.id);
      return {
        thought: `Click "${describe(target)}".`,
        action: { tool: "page.click", args: { elementId: target.id } },
      };
    }

    if (this.#submitted) {
      return { thought: "Form submitted.", done: true, summary: "Submitted the form." };
    }
    return {
      thought: "No actionable elements matched this task.",
      done: true,
      summary: summarizePage(current),
    };
  }

  async ask({ question, pageText, title, url }) {
    const excerpt = String(pageText ?? "").replace(/\s+/g, " ").trim().slice(0, 700);
    return [
      `Mock answer for: "${question}"`,
      `Page: ${title || "(untitled)"} — ${url || ""}`,
      `The page says: ${excerpt || "(no readable text)"}`,
      "",
      "Offline mock brain; pass --brain acp (opencode/deepseek-v4.1-flash-free) or --brain gemini for a real model.",
    ].join("\n");
  }
}

function hasValue(el) {
  return Boolean(el.value && String(el.value).trim());
}

function describe(el) {
  return (el.label || el.placeholder || el.name || el.text || el.tag || "element").slice(0, 80);
}

function isTextField(el) {
  if (el.disabled || el.readonly) return false;
  if (el.tag === "textarea") return true;
  if (el.tag === "input") {
    const type = (el.type || "text").toLowerCase();
    return ["text", "email", "tel", "url", "search", "number", "date", "time"].includes(type);
  }
  return el.role === "textbox" || el.role === "searchbox";
}

function isSubmit(el) {
  if (el.disabled) return false;
  const label = `${describe(el)} ${el.text}`.toLowerCase();
  if (el.type === "submit") return true;
  if (!(el.tag === "button" || el.role === "button" || el.tag === "input")) return false;
  return /submit|send|save|continue|create|sign ?up|register|log ?in|sign ?in|next|confirm|subscribe|apply|book|buy|checkout|add to cart|get started|request/.test(
    label,
  );
}

function isReadTask(task) {
  return (
    /^(read|summari[sz]e|tell me|what does|what is on|extract|describe|explain)/i.test(
      String(task ?? "").trim(),
    ) || /\b(read|summari[sz]e|extract)\b.*\bpage\b/i.test(task ?? "")
  );
}

function findSuccess(text) {
  const match = String(text ?? "").match(
    /(welcome aboard[^.\n]*|welcome[^.\n]*|thank you[^.\n]*|success[^.\n]*|saved[^.\n]*|submitted[^.\n]*|created[^.\n]*|sent[^.\n]*|confirmed[^.\n]*|booked[^.\n]*|added[^.\n]*)/i,
  );
  return match ? match[0].trim().slice(0, 160) : null;
}

function summarizePage(observation) {
  const text = String(observation?.text ?? "").replace(/\s+/g, " ").trim();
  if (!text) return `Page "${observation?.title ?? ""}" has no readable text.`;
  return `${observation?.title ?? "Page"}: ${text.slice(0, 300)}${text.length > 300 ? "…" : ""}`;
}

function valueFor(el, task) {
  const key = `${el.label ?? ""} ${el.placeholder ?? ""} ${el.name ?? ""}`.toLowerCase();
  const type = (el.type ?? "").toLowerCase();

  if (type === "number") return "42";
  if (type === "date") return new Date().toISOString().slice(0, 10);

  const rules = [
    [/e-?mail/, "ada@example.com"],
    [/company|organi[sz]ation|business|employer/, "Analytical Engines Ltd"],
    [/\b(first|given)\b/, "Ada"],
    [/\b(last|family|surname)\b/, "Lovelace"],
    [/full name|your name|\bname\b/, "Ada Lovelace"],
    [/phone|mobile|telephone/, "+1 555 0100"],
    [/team size|company size|employees|seats/, "11-50"],
    [/subject|headline|title/, "Hello from Universal CUA"],
    [/message|comment|notes|description|how can|feedback|details/, "Testing universal computer-use agent."],
    [/search|query|find/, String(task ?? "browser agent").slice(0, 60)],
    [/url|website|site/, "https://example.com"],
    [/city|town/, "London"],
    [/country/, "United Kingdom"],
    [/zip|postal|postcode/, "SW1A 1AA"],
    [/address/, "12 Analytical Engine Way"],
  ];

  for (const [pattern, value] of rules) if (pattern.test(key)) return value;
  return "Sample text";
}

function isPlaceholderOption(el) {
  if (!Array.isArray(el.options) || el.options.length === 0) return false;
  const current = el.value ?? "";
  if (!current) return true;
  const first = el.options[0];
  return Boolean(first && first.value === "" && current === first.value);
}

function chooseOption(el) {
  const options = (el.options ?? []).filter((option) => option.value !== "");
  if (!options.length) return null;
  const key = `${el.label ?? ""} ${el.name ?? ""}`.toLowerCase();
  const preferred = /team size|company size|employees|seats/.test(key)
    ? ["11-50", "51-200", "1-10"]
    : /country/.test(key)
      ? ["GB", "United Kingdom", "UK", "US"]
      : /plan|tier/.test(key)
        ? ["pro", "premium", "team", "business"]
        : [];
  for (const wanted of preferred) {
    const hit = options.find(
      (option) =>
        option.value.toLowerCase() === wanted.toLowerCase() ||
        option.text.toLowerCase() === wanted.toLowerCase() ||
        option.text.toLowerCase().includes(wanted.toLowerCase()),
    );
    if (hit) return hit;
  }
  return options[0];
}

function matchNamedTarget(task, elements) {
  const match = String(task ?? "").match(/click\s+(?:on\s+)?["“']?([^"”'.,]{2,40})["”']?/i);
  if (!match) return null;
  const wanted = match[1].trim().toLowerCase();
  if (/the\s+(button|link|element|tab)/i.test(wanted)) return null;
  return (
    elements.find(
      (el) =>
        `${describe(el)} ${el.text}`.toLowerCase().includes(wanted) &&
        (el.tag === "button" || el.tag === "a" || el.role === "button" || el.role === "link"),
    ) ?? null
  );
}
