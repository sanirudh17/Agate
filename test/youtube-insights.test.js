import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import {
  extractChaptersFromDescription,
  extractYouTubePlayerResponse,
  extractYouTubeVideoId,
  fetchYouTubeTranscript,
  findYouTubeUrlInText,
  parseYouTubeCaptions,
} from "../src/core/youtube.js";
import { normalizeEffortOptions, resolveSupportedEffort } from "../src/brains/acp.js";
import { extractSearchQuery, tryReflexDecision } from "../src/browser/reflex.js";
import { startAcpBridge } from "../src/daemon/acp-bridge.js";

test("YouTube extractor parses URLs, json3 & XML captions, chapters, and ytInitialPlayerResponse", async () => {
  assert.equal(extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s"), "dQw4w9WgXcQ");
  assert.equal(extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(extractYouTubeVideoId("https://www.youtube.com/shorts/abcDEF12345"), "abcDEF12345");
  assert.equal(
    findYouTubeUrlInText("Extract key insights from https://youtu.be/dQw4w9WgXcQ please."),
    "https://youtu.be/dQw4w9WgXcQ",
  );

  const json3 = JSON.stringify({
    events: [
      { tStartMs: 0, segs: [{ utf8: "Welcome to " }, { utf8: "Agate &amp; AI." }] },
      { tStartMs: 35000, segs: [{ utf8: "Key takeaway: zero-dependency transcripts." }] },
    ],
  });
  const parsedJson3 = parseYouTubeCaptions(json3);
  assert.match(parsedJson3, /\[0:00\] Welcome to Agate & AI\./);
  assert.match(parsedJson3, /\[0:35\] Key takeaway: zero-dependency transcripts\./);

  const xml = `<transcript><text start="12.5" dur="4">Hello &#39;world&#39;</text><text start="45.0" dur="3">Second point</text></transcript>`;
  const parsedXml = parseYouTubeCaptions(xml);
  assert.match(parsedXml, /\[0:12\] Hello 'world'/);
  assert.match(parsedXml, /\[0:45\] Second point/);

  const srv3 = `<timedtext format="3"><body><p t="120" d="4000"><s>Opening line</s></p><p t="35200" d="3000"><s>Key takeaway</s></p></body></timedtext>`;
  const parsedSrv3 = parseYouTubeCaptions(srv3);
  assert.match(parsedSrv3, /\[0:00\] Opening line/);
  assert.match(parsedSrv3, /\[0:35\] Key takeaway/);

  const chapters = extractChaptersFromDescription("0:00 Intro\n1:15 Architecture\n4:30 Demo");
  assert.equal(chapters.length, 3);
  assert.equal(chapters[1].title, "Architecture");

  const fakePlayer = {
    videoDetails: {
      title: "Building Fast AI Agents",
      author: "Agate Channel",
      lengthSeconds: "185",
      shortDescription: "0:00 Intro\n1:30 Transcript Pipeline\nDetails about agents.",
    },
    captions: {
      playerCaptionsTracklistRenderer: {
        captionTracks: [
          { languageCode: "en", kind: "asr", baseUrl: "https://mock.yt/captions?v=abcDEF12345" },
        ],
      },
    },
  };
  const fakeHtml = `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(fakePlayer)};</script></html>`;
  assert.equal(extractYouTubePlayerResponse(fakeHtml)?.videoDetails?.title, "Building Fast AI Agents");

  const yt = await fetchYouTubeTranscript("https://youtu.be/abcDEF12345", {
    fetchImpl: async (url) => ({
      ok: true,
      text: async () => (String(url).includes("mock.yt/captions") ? json3 : fakeHtml),
    }),
  });
  assert.equal(yt.ok, true);
  assert.equal(yt.title, "Building Fast AI Agents");
  assert.equal(yt.channel, "Agate Channel");
  assert.equal(yt.durationText, "3:05");
  assert.equal(yt.chapters.length, 2);
  assert.match(yt.transcript, /zero-dependency transcripts/);
});

test("ACP bridge /qa injects YouTube transcript & chapters and extension routes YouTube insights + stops batch on submit", async () => {
  let capturedAsk = null;
  const bridge = await startAcpBridge({
    port: 0,
    warmOnStart: false,
    providersFactory: async () => [],
    brainFactory: () => ({
      model: "mock",
      async ask(payload) {
        capturedAsk = payload;
        return "- Insight 1\n- Insight 2";
      },
      async close() {},
    }),
  });
  try {
    const res = await fetch(`${bridge.url}/qa`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task: "Extract key insights from this video",
        page: {
          title: "Building Fast AI Agents - YouTube",
          url: "https://www.youtube.com/watch?v=abcDEF12345",
          text: "",
          youtubeInfo: {
            ok: true,
            title: "Building Fast AI Agents",
            channel: "Agate Channel",
            durationText: "3:05",
            captionLang: "en",
            chapters: [{ time: "0:00", title: "Intro" }, { time: "1:30", title: "Demo" }],
            transcript: "[0:00] Welcome to Agate.\n[1:30] Live demo.",
          },
        },
      }),
    }).then((r) => r.json());

    assert.equal(res.ok, true);
    assert.match(capturedAsk.pageText, /YOUTUBE VIDEO METADATA: title="Building Fast AI Agents"/);
    assert.match(capturedAsk.pageText, /CHAPTERS:/);
    assert.match(capturedAsk.pageText, /TIMESTAMPED TRANSCRIPT:/);
    assert.match(capturedAsk.pageText, /\[1:30\] Live demo\./);

    const bgJs = await readFile(resolve("extension/background.js"), "utf8");
    assert.match(bgJs, /inspectYouTubeOnBridge/);
    assert.match(bgJs, /isYouTubeInsightRequest/);
    assert.match(bgJs, /action\.args\?\.submit \|\| isNavTool/);

    // Verify classifyIntent routes BOTH watching-video insights and typo/plural pasted YouTube links to fast QA!
    const fnMatch = bgJs.match(/function classifyIntent\([\s\S]*?\n\}/);
    assert.ok(fnMatch, "classifyIntent must exist in background.js");
    const classifyIntent = new Function(`${fnMatch[0]}; return classifyIntent;`)();
    assert.equal(
      classifyIntent(
        "Give me the 5 most important insights from this video with timestamps.",
        "https://www.youtube.com/watch?v=abcDEF12345",
      ).kind,
      "qa",
    );
    assert.equal(
      classifyIntent(
        "xtract the 4 key takeaways with timestamps from https://www.youtube.com/watch?v=arj7oStGLkU",
        "https://www.youtube.com/watch?v=otherVideo1",
      ).kind,
      "qa",
    );
    assert.equal(
      classifyIntent("Go to Wikipedia, search for \"Alan Turing\", and give me 3 short bullet points about him.", "edge://newtab").kind,
      "act",
    );
    assert.equal(
      classifyIntent("I want you to find the summary page from this PDF.", "file:///tmp/Travel_Policy.pdf").kind,
      "qa",
    );

    const contentJs = await readFile(resolve("extension/content.js"), "utf8");
    assert.match(contentJs, /!submitEl\.isConnected/);
    assert.match(contentJs, /viewBox", "0 0 10 10"/);

    const sidepanelJs = await readFile(resolve("extension/sidepanel.js"), "utf8");
    assert.match(sidepanelJs, /user-copy-btn/);
    assert.match(sidepanelJs, /rect x="10" y="10" width="11" height="11"/);
    assert.match(sidepanelJs, /function setEffortLevels\(/);
    assert.match(sidepanelJs, /prose-table-wrap/);

    // Dynamic per-model effort options & closest-effort mapping (e.g. hy4-flash-free [none, high] vs beam-free)
    const hy4Opts = normalizeEffortOptions([
      { value: "none", name: "None" },
      { value: "high", name: "High" },
      { value: "default", name: "Default" },
    ]);
    assert.deepEqual(hy4Opts, [
      { id: "none", label: "None" },
      { id: "high", label: "High" },
    ]);
    assert.equal(resolveSupportedEffort("low", ["none", "high", "default"]), "none");
    assert.equal(resolveSupportedEffort("medium", ["none", "high", "default"]), "high");
    assert.equal(resolveSupportedEffort("none", ["low", "medium", "high", "xhigh", "max"]), "low");

    const cliCfg = await fetch(`${bridge.url}/model/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "claude", model: "haiku", effort: "low" }),
    }).then((r) => r.json());
    assert.equal(cliCfg.ok, true);
    assert.deepEqual(cliCfg.efforts, []);

    // Deterministic 0ms search reflex: immediately types + submits Wikipedia search without waiting 30s on Main_Page
    assert.equal(
      extractSearchQuery('Go to Wikipedia, search for "Nikola Tesla", and give me 3 short bullet points about him.'),
      "Nikola Tesla",
    );
    const searchReflex = tryReflexDecision({
      task: 'Go to Wikipedia, search for "Nikola Tesla", and give me 3 short bullet points about him.',
      step: 1,
      history: [{ step: 0, tool: "page.navigate", args: { url: "https://en.wikipedia.org" } }],
      observation: {
        url: "https://en.wikipedia.org/wiki/Main_Page",
        title: "Wikipedia, the free encyclopedia",
        elements: [
          { id: "e1", tag: "input", type: "search", role: "combobox", label: "Search Wikipedia", placeholder: "Search Wikipedia" },
          { id: "e2", tag: "button", text: "Search" },
        ],
      },
    });
    assert.equal(searchReflex?.reflex, true);
    assert.equal(searchReflex?.done, false);
    assert.equal(searchReflex?.actions?.[0]?.tool, "page.type");
    assert.equal(searchReflex?.actions?.[0]?.args?.elementId, "e1");
    assert.equal(searchReflex?.actions?.[0]?.args?.text, "Nikola Tesla");
    assert.equal(searchReflex?.actions?.[0]?.args?.submit, true);

    // Once on /wiki/Nikola_Tesla, search reflex yields to the LLM to read & summarize the real article
    const afterSearch = tryReflexDecision({
      task: 'Go to Wikipedia, search for "Nikola Tesla", and give me 3 short bullet points about him.',
      step: 2,
      history: [{ step: 1, tool: "page.type", args: { elementId: "e1", text: "Nikola Tesla", submit: true } }],
      observation: {
        url: "https://en.wikipedia.org/wiki/Nikola_Tesla",
        title: "Nikola Tesla - Wikipedia",
        elements: [{ id: "e1", tag: "input", type: "search", label: "Search Wikipedia" }],
      },
    });
    assert.equal(afterSearch, null);
  } finally {
    await bridge.close();
  }
});
