import { BrainError } from "../core/errors.js";
import { fenceUntrustedContent, PROMPT_INJECTION_FENCE_RULE } from "../core/security.js";
import { formatBrowserSnapshot } from "../browser/snapshot.js";

// Page Q&A: when the open page cannot answer (the question is about another site, or needs a search
// or a click), the model says so with this marker and the agent goes and finds the answer.
export const QA_NEEDS_BROWSING = "NEEDS_BROWSING";
export const QA_NEEDS_BROWSING_RULE =
  "If the page content does not contain the answer and finding it needs another page or site (a search, a link, a different website), reply with exactly NEEDS_BROWSING and nothing else.";

export const REPAIR_DECISION_PROMPT = [
  "Your previous reply was not a valid JSON decision object.",
  "Reply with ONLY one valid JSON object and no markdown:",
  '{"thought":"...","actions":[{"tool":"...","args":{...}}]}',
  "or",
  '{"thought":"...","action":{"tool":"...","args":{...}}}',
  "or",
  '{"thought":"...","done":true,"summary":"..."}',
].join("\n");

export function buildDecisionSystemPrompt({ batch = true, product = "agate" } = {}) {
  const actionShape = batch
    ? [
        '{"thought":"short reason","actions":[{"tool":"<tool name>","args":{...}}, ...]}',
        '{"thought":"short reason","action":{"tool":"<tool name>","args":{...}}}',
        '{"thought":"short reason","done":true,"summary":"what happened"}',
      ]
    : [
        '{"thought":"short reason","action":{"tool":"<tool name>","args":{...}}}',
        '{"thought":"short reason","done":true,"summary":"what happened"}',
      ];

  const batchRule = batch
    ? "- On multi-field forms on the current page, prefer batching independent actions in order inside `actions` (type fields, select dropdowns, check boxes, and click Submit last). Stop a batch at submit or navigation so the next step re-observes."
    : "- Emit exactly one action per reply.";

  return [
    `JSON action planner for Chrome/Edge extension (${product}) and Windows desktop apps.`,
    "You output ONE raw JSON object (`page.*` / `tabs.*` / `desktop.*`); it is executed automatically. NEVER claim browser or desktop tools are unavailable. ZERO over-reasoning, NO markdown, NO prose.",
    "",
    "Shapes:",
    ...actionShape,
    "",
    "IF -> DO (act immediately):",
    "- Target button/link/option visible -> click its elementId now (batch option + Next/Submit if both visible).",
    "- Empty form fields or rough notes OR uploaded files -> batch ALL independent fills/selects/checkboxes + Submit in ONE `actions` array; attach uploaded files via `page.upload({ elementId, fileName })`. Map every detail accurately; never skip required fields or fabricate.",
    "- Already loaded with elements -> NEVER waste a step on `page.wait`.",
    "- NEVER return done:true until EVERY requested browser action (search, click, navigate, fill) has actually executed on the page — never answer from memory instead of searching/acting.",
    "- Task complete on current page -> `done:true` immediately with a crisp formatted `summary`.",
    "- A task to find a hotel, flight, product, paper, recipe or similar: the summary names at least one specific item from the results with its key details (price, rating, times, date). A loaded results page alone is not an answer.",
    "- Windows app task -> `desktop.launch` it (or act on DESKTOP APP if it is already shown), batch the clicks/fills by control NAME, and read the result from DESKTOP APP before `done:true`. Every fact in the summary must appear in DESKTOP APP; if it does not, desktop.read({ query }) for it. Never answer an app task from memory.",
    "- `suspected_noop` -> try a different control or scroll; never repeat the same failing click.",
    "- Latest / newest / cheapest / highest-rated / lowest-rated (a one-star review) / most-reviewed: set the site's own sort or filter for it (e.g. Sort: Newest) before reading the first result; the default order is usually \"relevance\" or \"most helpful\".",
    "- A search that finds nothing: try up to two broader or related queries (a synonym, the parent field: astrophysics -> physics; keep the same filters), then one web search restricted to the site (https://www.google.com/search?q=site:<domain>+<words>), before answering that none exist. If none exist, say so plainly with what you searched.",
    "- VERDICT error_page (404 / removed item or course): do at most ONE quick site search for the title in case it moved to a new URL; if still missing, return done:true immediately stating the page returned 404 and the item is no longer available.",
    "- Dexter-First visual-motor priority: when `page.visualAct` is listed (Dexter-1 0.8B installed), prefer `page.visualAct({ instruction })` as your FIRST choice for clicks, drags, sliders, toggles, modals, and non-DOM/canvas widgets (VERDICT canvas_only); automatically fall back to DOM `page.click` / `page.type` / `page.select` if visualAct fails or is not installed.",
    "- Ranked by rating: count only established entries (many votes/reviews); use the site's top-rated chart or a minimum-votes filter. A 10/10 from a handful of votes is noise.",
    "- \"Most popular / most starred / biggest\" on a site: a keyword search can miss the leader; also open the well-known candidates by name and compare their numbers.",
    "- A list (formats, features, steps, ingredients, options): read the whole section (page.find / page.read) and give EVERY item it lists, in the site's words.",
    "- What a review / post / comment says: quote its words (open \"More\" / \"Read more\"). \"Latest\" = sorted by newest/date; give its date.",
    "- Several questions in one task: answer every part. Before done:true check each against the page; for a missing part page.find its key word (e.g. \"store\", \"refrigerat\") before saying the page lacks it. When any of several results would do and the one you opened lacks a requested part, open the next qualifying result that has it.",
    "- page.find finds text anywhere on the page (it scrolls to load more). A match marked hidden is in a closed menu or dialog: click the control that opens it (Sort, Filter, More), then choose.",
    "- A setting / default / spec value: take it from the authoritative source (the config or spec file, the official table), not a demo widget or example.",
    "- Calculator and knowledge sites (Wolfram|Alpha, converters): answer with the site's computed result as shown (copy the result text), never your own derivation.",
    "- Number conditions (over 60 reviews, 4.5+ stars, under $50): sites count \"ratings\" and \"reviews\" separately; either count meets a reviews condition. If nothing meets every condition, answer with the closest item and its exact numbers and say which condition it misses; never only \"none\".",
    "- Irreversible final steps (pay, place order, delete, send, publish, transfer, cancel a subscription): click them ONLY when the task explicitly says to; otherwise stop just before with done:true and say what is ready to confirm. CAPTCHA, login and payment details are the user's.",
    "- Use ONLY observed elementIds & listed TOOLS. Never hallucinate unobserved data.",
    `- ${PROMPT_INJECTION_FENCE_RULE}`,
    batchRule,
    "- Keep `thought` to 2-6 words max. Emit JSON immediately.",
  ].join("\n");
}

function compactElement(el) {
  const out = { id: el.id, tag: el.tag };
  if (el.type) out.type = el.type;
  if (el.role) out.role = el.role;
  if (el.label) out.label = el.label;
  if (el.text) out.text = el.text;
  if (el.value) out.value = el.value;
  if (el.placeholder) out.placeholder = el.placeholder;
  if (el.href) out.href = el.href;
  if (el.checked !== null && el.checked !== undefined) out.checked = el.checked;
  if (el.disabled) out.disabled = true;
  if (el.readonly) out.readonly = true;
  if (Array.isArray(el.options) && el.options.length) out.options = el.options;
  return out;
}

export function formatPerceptionForModel(perception) {
  if (!perception) return {};
  const payload = {
    url: perception.url,
    title: perception.title,
    viewport: perception.viewport,
    scroll: perception.scroll,
    elements: (perception.elements ?? []).map(compactElement),
    text: String(perception.text ?? "").slice(0, 3200),
  };
  if (perception.selection?.text) payload.selection = perception.selection;
  if (perception.axSummary?.nodes?.length) {
    payload.axSummary = {
      totalNodes: perception.axSummary.totalNodes,
      nodes: perception.axSummary.nodes.slice(0, 35),
    };
  }
  if (perception.domSnapshot) payload.domSnapshot = perception.domSnapshot;
  if (perception.osDesktop?.windows?.length) {
    payload.osWindows = perception.osDesktop.windows.slice(0, 20);
  }
  if (perception.meta?.unknown) payload.adapterWarning = perception.meta.warning;
  return payload;
}

export function formatHistoryForModel(history = []) {
  if (!history.length) return "(none)";
  return history
    .slice(-10)
    .map((entry, index) => {
      const result = typeof entry.result === "string" ? entry.result : JSON.stringify(entry.result);
      const tag = entry.batchIndex !== undefined ? `${entry.step ?? index + 1}.${entry.batchIndex + 1}` : `${entry.step ?? index + 1}`;
      return `step ${tag}: ${entry.action?.tool}(${JSON.stringify(entry.action?.args ?? {})}) -> ${String(result).slice(0, 350)}`;
    })
    .join("\n");
}

/**
 * A long run is usually going in circles (the same search, the same page): past step 18 the model
 * is told to wrap up, and past 26 to answer now from what it has read, saying what is unconfirmed.
 * An answer with what was found beats a run that ends with nothing.
 */
export function stepBudgetNote(step) {
  const n = Number(step) || 0;
  if (n >= 26) return [`BUDGET: step ${n}. Answer NOW: done:true with what you have found (say what is unconfirmed). Only one more action if it surely finishes the task.`];
  if (n >= 18) return [`BUDGET: step ${n}. Wrap up: finish within the next few steps; do not repeat searches or pages already seen (PREVIOUS STEPS).`];
  return [];
}

// "December 20th", "the latest game", "this month": a date without a year means its next occurrence.
export function todayLine(now = new Date()) {
  const day = now.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  return `TODAY: ${day} (a date in the task without a year means its next occurrence from today)`;
}

// Searches some sites take whole in the URL: one page.navigate instead of 10-20 steps of form filling,
// date pickers and steppers (the steps that ran out a run's time). Each template was opened and its
// page checked to show the requested search. Shown only while the current page is on that site.
const SITE_SEARCH_URLS = [
  {
    host: /(^|\.)booking\.com$/i,
    hint: "https://www.booking.com/searchresults.html?ss=<place>&checkin=YYYY-MM-DD&checkout=YYYY-MM-DD&group_adults=<adults>&no_rooms=<rooms>&group_children=0 (then sort and filter on the results page)",
  },
  {
    host: /(^|\.)arxiv\.org$/i,
    hint: "https://arxiv.org/search/advanced?advanced=&terms-0-operator=AND&terms-0-term=<words>&terms-0-field=<all|title|author|abstract>&classification-include_cross_list=include&date-filter_by=<all_dates|date_range>&date-from_date=YYYY-MM-DD&date-to_date=YYYY-MM-DD&abstracts=show&size=50&order=<-announced_date_first for newest|announced_date_first for oldest> (a second condition: add terms-1-operator=AND&terms-1-term=<words>&terms-1-field=<field>)",
  },
  {
    host: /(^|\.)google\.[a-z.]+$/i,
    path: /^\/travel\/flights/i,
    hint: "https://www.google.com/travel/flights?q=Flights%20from%20<origin>%20to%20<destination>%20on%20YYYY-MM-DD%20through%20YYYY-MM-DD (one way: q=One%20way%20flights%20from%20<origin>%20to%20<destination>%20on%20YYYY-MM-DD); then check the fields and set the sort or filters the task asks for",
  },
];

export function siteSearchHint(url) {
  let u;
  try {
    u = new URL(String(url || ""));
  } catch {
    return [];
  }
  const site = SITE_SEARCH_URLS.find((s) => s.host.test(u.hostname) && (!s.path || s.path.test(u.pathname)));
  return site ? [`SITE SHORTCUT: to search this site in one step, page.navigate to ${site.hint}`] : [];
}

export function formatStepUserPrompt({ task, step, tools, perception, history }) {
  return [
    `TASK: ${task}`,
    todayLine(),
    `STEP: ${step}`,
    ...(perception?.desktopOnly ? [] : siteSearchHint(perception?.url)),
    ...(perception?.desktopOnly || !Array.isArray(perception?.atlasLines) ? [] : perception.atlasLines),
    ...stepBudgetNote(step),
    "",
    "TOOLS:",
    tools,
    "",
    ...(perception?.desktopOnly
      ? []
      : [
          "CURRENT PAGE (compact interactive snapshot; use elementId like \"e1\" or \"@e1\"):",
          // The page text the extension sends (up to ~4000 characters with its image text, dates and
          // joined table rows), not a 1200-character peek that cut those off.
          fenceUntrustedContent(formatBrowserSnapshot(perception, { interactiveOnly: true, includeText: true, textLimit: 5000 }), "snapshot"),
        ]),
    ...(perception?.desktopSnapshot
      ? ["", `DESKTOP APP${perception.desktopApp ? ` (${perception.desktopApp})` : ""} (target controls by name or @dN):`, fenceUntrustedContent(perception.desktopSnapshot, "desktop")]
      : perception?.desktopOnly
        ? ["", "DESKTOP APP: none open yet. Start with desktop.launch({ app })."]
        : []),
    ...(perception?.osDesktop?.windows?.length
      ? ["", "OS WINDOWS:", JSON.stringify(perception.osDesktop.windows.slice(0, 15))]
      : []),
    "",
    "PREVIOUS STEPS:",
    formatHistoryForModel(history),
  ].join("\n");
}

/** Extract the first balanced JSON object from free-form model output. */
export function extractJson(text) {
  const source = String(text ?? "").trim();
  if (!source) return null;

  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : source;

  const start = candidate.indexOf("{");
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const char = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  // The reply ended with its closing braces missing (GPT-6 at low effort drops the last "}"):
  // complete it when the rest is whole.
  if (depth > 0 && depth <= 4 && !inString) {
    try {
      return JSON.parse(candidate.slice(start).trimEnd() + "}".repeat(depth));
    } catch {
      return null;
    }
  }
  return null;
}

export function isDecision(value) {
  if (!value || typeof value !== "object") return false;
  if (value.done === true) return true;
  if (typeof value.action?.tool === "string" && value.action.tool.length > 0) return true;
  if (
    Array.isArray(value.actions) &&
    value.actions.length > 0 &&
    value.actions.every((item) => item && typeof item.tool === "string" && item.tool.length > 0)
  ) {
    return true;
  }
  return false;
}

/**
 * Parse a JSON decision from model text (or reasoning fallback), issuing one
 * repair prompt if the initial reply is malformed.
 */
export async function resolveDecisionWithRepair(firstReply, repairCall, brainLabel = "Brain") {
  let decision = extractJson(firstReply.text) ?? extractJson(firstReply.reasoning);
  if (isDecision(decision)) return decision;

  const secondReply = await repairCall(REPAIR_DECISION_PROMPT);
  decision = extractJson(secondReply.text) ?? extractJson(secondReply.reasoning);
  if (isDecision(decision)) return decision;

  const seen = [firstReply.text, firstReply.reasoning, secondReply.text, secondReply.reasoning]
    .map((part) => String(part ?? "").trim())
    .filter(Boolean)
    .join(" | ")
    .slice(0, 400);

  throw new BrainError(
    `${brainLabel} returned invalid decision JSON (produced ${seen ? `"${seen}"` : "no text"}).`,
  );
}
