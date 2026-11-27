/**
 * Zero-dependency Dia-style YouTube Video Transcript, Chapter & Metadata Extractor.
 *
 * Extracts `ytInitialPlayerResponse` (title, channel, duration, description, chapters,
 * and timedtext `captionTracks`) from any YouTube watch/shorts/live/youtu.be URL and
 * formats clean timestamped transcript segments so Agate can deliver instant key insights
 * without watching the video or needing any external API/binary.
 */

export function extractYouTubeVideoId(input) {
  const s = String(input || "").trim();
  if (!s) return null;
  if (/^[a-zA-Z0-9_-]{11}$/.test(s)) return s;
  const patterns = [
    /(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/watch\?[^\s#]*\bv=([a-zA-Z0-9_-]{11})/i,
    /(?:https?:\/\/)?youtu\.be\/([a-zA-Z0-9_-]{11})/i,
    /(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{11})/i,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m) return m[1];
  }
  return null;
}

export function findYouTubeUrlInText(text) {
  const m = String(text || "").match(
    /https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?[^\s)]+|shorts\/[a-zA-Z0-9_-]{11}|live\/[a-zA-Z0-9_-]{11})|youtu\.be\/[a-zA-Z0-9_-]{11})/i,
  );
  return m ? m[0].replace(/[.,!?;:]+$/, "") : "";
}

export function formatTimestamp(totalSec) {
  const sec = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function decodeHtmlEntities(raw) {
  return String(raw || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

export function extractChaptersFromDescription(description) {
  const chapters = [];
  const lines = String(description || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const m = line.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s*[-–—|:]?\s*(.{2,90})$/);
    if (!m) continue;
    const sec = (m[1] ? Number(m[1]) * 3600 : 0) + Number(m[2]) * 60 + Number(m[3]);
    chapters.push({ time: formatTimestamp(sec), seconds: sec, title: m[4].trim() });
    if (chapters.length >= 40) break;
  }
  return chapters.length >= 2 ? chapters : [];
}

/**
 * Parse YouTube `json3` or XML timedtext captions into compact timestamped blocks
 * (~30s windows) so transcripts preserve timeline references without blowing token budgets.
 */
export function parseYouTubeCaptions(raw, { maxChars = 18000 } = {}) {
  const str = String(raw || "").trim();
  if (!str) return "";
  const cues = [];

  if (str.startsWith("{")) {
    try {
      const parsed = JSON.parse(str);
      for (const ev of parsed?.events || []) {
        if (!Array.isArray(ev?.segs)) continue;
        const text = decodeHtmlEntities(ev.segs.map((s) => s?.utf8 || "").join(""));
        if (!text) continue;
        cues.push({ startSec: (Number(ev.tStartMs) || 0) / 1000, text });
      }
    } catch {
      /* fall through to XML parser */
    }
  }

  if (!cues.length && /<text\b|<p\b/i.test(str)) {
    const xmlRe = /<(?:text|p)\b[^>]*\b(?:start|t)="([\d.]+)"[^>]*>([\s\S]*?)<\/(?:text|p)>/gi;
    let m;
    while ((m = xmlRe.exec(str)) !== null) {
      const rawStart = Number(m[1]) || 0;
      const startSec = /<p\b/i.test(m[0]) ? rawStart / 1000 : rawStart;
      const text = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, " "));
      if (text) cues.push({ startSec, text });
    }
  }

  if (!cues.length) return "";

  const blocks = [];
  let bucketStart = cues[0].startSec;
  let bucketParts = [];
  let totalChars = 0;

  const flush = () => {
    if (!bucketParts.length) return;
    const line = `[${formatTimestamp(bucketStart)}] ${bucketParts.join(" ").replace(/\s+/g, " ").trim()}`;
    blocks.push(line);
    totalChars += line.length + 1;
    bucketParts = [];
  };

  for (const cue of cues) {
    if (totalChars >= maxChars) break;
    if (bucketParts.length && (cue.startSec - bucketStart >= 30 || bucketParts.join(" ").length >= 340)) {
      flush();
      bucketStart = cue.startSec;
    }
    bucketParts.push(cue.text);
  }
  flush();

  return blocks.join("\n").slice(0, maxChars);
}

function extractBalancedJson(source, marker) {
  const idx = source.indexOf(marker);
  if (idx < 0) return null;
  const start = source.indexOf("{", idx + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function extractYouTubePlayerResponse(html) {
  const src = String(html || "");
  return (
    extractBalancedJson(src, "ytInitialPlayerResponse =") ||
    extractBalancedJson(src, "var ytInitialPlayerResponse =") ||
    extractBalancedJson(src, 'window["ytInitialPlayerResponse"] =') ||
    null
  );
}

export function pickBestCaptionTrack(tracks = []) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const manualEn = tracks.find((t) => /^en\b/i.test(t?.languageCode || "") && t?.kind !== "asr");
  if (manualEn) return manualEn;
  const anyEn = tracks.find((t) => /^en\b/i.test(t?.languageCode || ""));
  if (anyEn) return anyEn;
  const manualAny = tracks.find((t) => t?.kind !== "asr");
  return manualAny || tracks[0];
}

export async function fetchYouTubeTranscript(
  urlOrId,
  { fetchImpl = globalThis.fetch, maxChars = 18000, timeoutMs = 15000 } = {},
) {
  const videoId = extractYouTubeVideoId(urlOrId);
  if (!videoId) {
    return { ok: false, error: "Not a valid YouTube video URL or ID" };
  }
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const webHeaders = {
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "accept-language": "en-US,en;q=0.9",
  };
  const androidHeaders = {
    "user-agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14)",
    "accept-language": "en-US,en;q=0.9",
  };

  async function loadCaptionsFromTrack(trackObj, reqHeaders) {
    if (!trackObj?.baseUrl) return "";
    const json3Url = trackObj.baseUrl.includes("fmt=")
      ? trackObj.baseUrl
      : `${trackObj.baseUrl}${trackObj.baseUrl.includes("?") ? "&" : "?"}fmt=json3`;
    try {
      const cr = await fetchImpl(json3Url, { headers: reqHeaders, signal: AbortSignal.timeout(timeoutMs) });
      if (cr?.ok) {
        const parsed = parseYouTubeCaptions(await cr.text(), { maxChars });
        if (parsed) return parsed;
      }
    } catch {
      /* fallback to raw baseUrl */
    }
    try {
      const cr2 = await fetchImpl(trackObj.baseUrl, { headers: reqHeaders, signal: AbortSignal.timeout(timeoutMs) });
      if (cr2?.ok) {
        const parsed = parseYouTubeCaptions(await cr2.text(), { maxChars });
        if (parsed) return parsed;
      }
    } catch {
      /* ignore */
    }
    return "";
  }

  let player = null;
  let track = null;
  let transcript = "";

  // 1) Fast path: YouTube Android Innertube player endpoint (avoids WEB PoToken empty-body timedtext responses
  //    and skips downloading the 1.5 MB watch HTML page).
  try {
    const ir = await fetchImpl("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
      method: "POST",
      headers: { ...androidHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        videoId,
        context: {
          client: { clientName: "ANDROID", clientVersion: "20.10.38", hl: "en", gl: "US" },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (ir?.ok && typeof ir.json === "function") {
      const ip = await ir.json().catch(() => null);
      if (ip?.videoDetails) player = ip;
      const aTrack = pickBestCaptionTrack(ip?.captions?.playerCaptionsTracklistRenderer?.captionTracks || []);
      if (aTrack) {
        track = aTrack;
        transcript = await loadCaptionsFromTrack(aTrack, androidHeaders);
      }
    }
  } catch {
    /* fall through to watch HTML */
  }

  // 2) Fallback: watch HTML `ytInitialPlayerResponse` (works when Innertube is blocked or mocked)
  if (!player?.videoDetails || !transcript) {
    try {
      const res = await fetchImpl(watchUrl, { headers: webHeaders, signal: AbortSignal.timeout(timeoutMs) });
      if (res?.ok) {
        const html = await res.text();
        const wp = extractYouTubePlayerResponse(html);
        if (wp?.videoDetails && !player?.videoDetails) player = wp;
        if (!transcript) {
          const wTrack = pickBestCaptionTrack(wp?.captions?.playerCaptionsTracklistRenderer?.captionTracks || []);
          if (wTrack) {
            track = track || wTrack;
            const wt = await loadCaptionsFromTrack(wTrack, webHeaders);
            if (wt) {
              track = wTrack;
              transcript = wt;
            }
          }
        }
      }
    } catch {
      /* keep whatever player metadata we already got */
    }
  }

  const vd = player?.videoDetails || {};
  const description = String(vd.shortDescription || "").slice(0, 3000);
  const chapters = extractChaptersFromDescription(description);

  const durationSec = Number(vd.lengthSeconds) || 0;
  return {
    ok: Boolean(vd.title || transcript),
    videoId,
    url: watchUrl,
    title: String(vd.title || ""),
    channel: String(vd.author || ""),
    durationSec,
    durationText: durationSec ? formatTimestamp(durationSec) : "",
    captionLang: track?.languageCode || "",
    isAutoGenerated: track?.kind === "asr",
    chapters,
    description,
    transcript,
    chars: transcript.length,
    ...(transcript ? {} : { note: "No caption/transcript track was available for this video; using video title, chapters, and description." }),
  };
}
