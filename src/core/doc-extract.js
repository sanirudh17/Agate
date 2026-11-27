import { extname } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";

function decodeXmlEntities(str) {
  return String(str ?? "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return "";
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return "";
      }
    })
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function normalizeExtractedText(text, maxChars = 16000) {
  const cleaned = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const truncated = cleaned.length > maxChars;
  return {
    text: truncated ? cleaned.slice(0, maxChars) : cleaned,
    chars: cleaned.length,
    truncated,
  };
}

/* ------------------------------------------------------------------ */
/* Zero-dependency ZIP reader + DOCX XML text extractor               */
/* ------------------------------------------------------------------ */

function readZipEntries(buf) {
  const entries = new Map();
  if (!Buffer.isBuffer(buf) || buf.length < 22) return entries;

  // Locate End-of-Central-Directory (EOCD) signature 0x06054b50 near tail
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) return entries;

  const cdCount = buf.readUInt16LE(eocdPos + 10);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  let pos = cdOffset;

  for (let i = 0; i < cdCount && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataEnd);
    try {
      if (method === 0) {
        entries.set(name, rawSlice);
      } else if (method === 8) {
        entries.set(name, inflateRawSync(rawSlice));
      }
    } catch {
      /* skip corrupt entry */
    }
  }
  return entries;
}

function xmlWordToText(xml) {
  const s = String(xml ?? "")
    .replace(/<w:tab\b[^>]*\/>/gi, "\t")
    .replace(/<w:br\b[^>]*\/>/gi, "\n")
    .replace(/<w:cr\b[^>]*\/>/gi, "\n")
    .replace(/<\/w:p>\s*<\/w:tc>\s*<\/w:tr>/gi, "\n")
    .replace(/<\/w:p>\s*<\/w:tc>/gi, "\t")
    .replace(/<\/w:tc>\s*<\/w:tr>/gi, "\n")
    .replace(/<\/w:tc>/gi, "\t")
    .replace(/<\/w:tr>/gi, "\n")
    .replace(/<\/w:p>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeXmlEntities(s);
}

export function extractDocxText(buffer, { maxChars = 16000 } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const entries = readZipEntries(buf);
  if (!entries.size) {
    return { ok: false, format: "docx", text: "", chars: 0, truncated: false, note: "Invalid or empty DOCX archive" };
  }

  const parts = [];
  const headerKeys = [...entries.keys()].filter((k) => /^word\/header\d*\.xml$/i.test(k)).sort();
  const footerKeys = [...entries.keys()].filter((k) => /^word\/footer\d*\.xml$/i.test(k)).sort();
  const ordered = [
    ...headerKeys,
    ...(entries.has("word/document.xml") ? ["word/document.xml"] : []),
    ...footerKeys,
  ];

  for (const key of ordered) {
    const xmlBuf = entries.get(key);
    if (!xmlBuf) continue;
    const txt = xmlWordToText(xmlBuf.toString("utf8")).trim();
    if (txt) parts.push(txt);
  }

  const out = normalizeExtractedText(parts.join("\n\n"), maxChars);
  return {
    ok: out.text.length > 0,
    format: "docx",
    ...out,
    ...(out.text.length === 0 ? { note: "No readable text found inside DOCX" } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Zero-dependency PDF stream + ToUnicode CMap text extractor         */
/* ------------------------------------------------------------------ */

function decodePdfLiteralString(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const esc = raw[i];
    if (esc === "n") out += "\n";
    else if (esc === "r") out += "\r";
    else if (esc === "t") out += "\t";
    else if (esc === "b") out += "\b";
    else if (esc === "f") out += "\f";
    else if (esc === "\\" || esc === "(" || esc === ")") out += esc;
    else if (esc === "\r" || esc === "\n") {
      if (esc === "\r" && raw[i + 1] === "\n") i += 1;
    } else if (esc >= "0" && esc <= "7") {
      let oct = esc;
      if (raw[i + 1] >= "0" && raw[i + 1] <= "7") oct += raw[++i];
      if (raw[i + 1] >= "0" && raw[i + 1] <= "7") oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
    } else {
      out += esc;
    }
  }
  // Handle UTF-16BE BOM inside literal string
  if (out.length >= 2 && out.charCodeAt(0) === 0xfe && out.charCodeAt(1) === 0xff) {
    let utf16 = "";
    for (let i = 2; i + 1 < out.length; i += 2) {
      utf16 += String.fromCharCode((out.charCodeAt(i) << 8) | out.charCodeAt(i + 1));
    }
    return utf16;
  }
  return out;
}

function hexToUtf16String(hex) {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length === 2) return String.fromCharCode(parseInt(clean, 16));
  let out = "";
  const start = clean.toUpperCase().startsWith("FEFF") ? 4 : 0;
  for (let i = start; i + 3 < clean.length; i += 4) {
    out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
  }
  return out;
}

function parseCMapTable(streamText, cmap) {
  if (!streamText.includes("beginbfchar") && !streamText.includes("beginbfrange")) return;

  const bfCharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfCharRe.exec(streamText)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let p;
    while ((p = pairRe.exec(m[1])) !== null) {
      cmap.set(p[1].toUpperCase(), hexToUtf16String(p[2]));
    }
  }

  const bfRangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfRangeRe.exec(streamText)) !== null) {
    const rangeRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([^\]]+)\])/g;
    let r;
    while ((r = rangeRe.exec(m[1])) !== null) {
      const startHex = r[1].toUpperCase();
      const endHex = r[2].toUpperCase();
      const startCode = parseInt(startHex, 16);
      const endCode = parseInt(endHex, 16);
      const width = startHex.length;
      if (endCode - startCode > 512) continue;
      if (r[3]) {
        const baseDst = parseInt(r[3], 16);
        for (let code = startCode; code <= endCode; code++) {
          const key = code.toString(16).toUpperCase().padStart(width, "0");
          cmap.set(key, String.fromCodePoint(baseDst + (code - startCode)));
        }
      } else if (r[4]) {
        const targets = [...r[4].matchAll(/<([0-9a-fA-F]+)>/g)].map((x) => x[1]);
        for (let i = 0; i < targets.length && startCode + i <= endCode; i++) {
          const key = (startCode + i).toString(16).toUpperCase().padStart(width, "0");
          cmap.set(key, hexToUtf16String(targets[i]));
        }
      }
    }
  }
}

function decodePdfHexString(hexRaw, cmap) {
  const clean = String(hexRaw || "").replace(/\s+/g, "").toUpperCase();
  if (!clean) return "";
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  if (padded.startsWith("FEFF")) return hexToUtf16String(padded);

  if (cmap && cmap.size > 0) {
    // Try 4-hex-digit (2-byte CID) mapping first, then 2-hex-digit (1-byte)
    let out4 = "";
    let hits4 = 0;
    if (padded.length % 4 === 0) {
      for (let i = 0; i < padded.length; i += 4) {
        const k = padded.slice(i, i + 4);
        if (cmap.has(k)) {
          out4 += cmap.get(k);
          hits4 += 1;
        }
      }
      if (hits4 > 0 && hits4 * 4 >= padded.length * 0.5) return out4;
    }
    let out2 = "";
    let hits2 = 0;
    for (let i = 0; i < padded.length; i += 2) {
      const k = padded.slice(i, i + 2);
      if (cmap.has(k)) {
        out2 += cmap.get(k);
        hits2 += 1;
      } else {
        const code = parseInt(k, 16);
        if (code >= 32 && code < 127) out2 += String.fromCharCode(code);
      }
    }
    if (hits2 > 0) return out2;
  }

  let ascii = "";
  for (let i = 0; i < padded.length; i += 2) {
    const code = parseInt(padded.slice(i, i + 2), 16);
    if (code === 10 || code === 13 || code === 9 || (code >= 32 && code <= 126) || (code >= 160 && code <= 255)) {
      ascii += String.fromCharCode(code);
    }
  }
  return ascii;
}

function extractTextFromPdfContentStream(content, cmap) {
  const out = [];
  const btRe = /\bBT\b([\s\S]*?)\bET\b/g;
  let block;
  while ((block = btRe.exec(content)) !== null) {
    const body = block[1];
    let i = 0;
    let lineBuf = "";
    const flushLine = () => {
      if (lineBuf) {
        out.push(lineBuf);
        lineBuf = "";
      }
    };

    const readLiteral = () => {
      // body[i] === '('
      i += 1;
      let depth = 1;
      let raw = "";
      while (i < body.length && depth > 0) {
        const c = body[i];
        if (c === "\\") {
          raw += c + (body[i + 1] ?? "");
          i += 2;
          continue;
        }
        if (c === "(") depth += 1;
        else if (c === ")") {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            break;
          }
        }
        raw += c;
        i += 1;
      }
      return decodePdfLiteralString(raw);
    };

    const readHex = () => {
      // body[i] === '<' (not '<<')
      i += 1;
      let raw = "";
      while (i < body.length && body[i] !== ">") {
        raw += body[i++];
      }
      if (body[i] === ">") i += 1;
      return decodePdfHexString(raw, cmap);
    };

    const tokens = [];
    while (i < body.length) {
      const c = body[i];
      if (/\s/.test(c)) {
        i += 1;
        continue;
      }
      if (c === "%") {
        while (i < body.length && body[i] !== "\n" && body[i] !== "\r") i += 1;
        continue;
      }
      if (c === "(") {
        tokens.push({ kind: "str", value: readLiteral() });
        continue;
      }
      if (c === "<" && body[i + 1] !== "<") {
        tokens.push({ kind: "str", value: readHex() });
        continue;
      }
      if (c === "[") {
        i += 1;
        const arr = [];
        while (i < body.length && body[i] !== "]") {
          if (/\s/.test(body[i])) {
            i += 1;
            continue;
          }
          if (body[i] === "(") {
            arr.push({ kind: "str", value: readLiteral() });
          } else if (body[i] === "<" && body[i + 1] !== "<") {
            arr.push({ kind: "str", value: readHex() });
          } else {
            let num = "";
            while (i < body.length && !/[\s()<>[\]]/.test(body[i])) num += body[i++];
            const val = Number(num);
            if (Number.isFinite(val)) arr.push({ kind: "num", value: val });
          }
        }
        if (body[i] === "]") i += 1;
        tokens.push({ kind: "arr", value: arr });
        continue;
      }
      let word = "";
      while (i < body.length && !/[\s()<>[\]/]/.test(body[i])) word += body[i++];
      if (!word) {
        i += 1;
        continue;
      }
      if (word === "Tj") {
        const prev = tokens.pop();
        if (prev?.kind === "str") lineBuf += prev.value;
      } else if (word === "'" || word === '"') {
        const prev = tokens.pop();
        flushLine();
        if (prev?.kind === "str") lineBuf += prev.value;
      } else if (word === "TJ") {
        const prev = tokens.pop();
        if (prev?.kind === "arr") {
          for (const item of prev.value) {
            if (item.kind === "str") lineBuf += item.value;
            else if (item.kind === "num" && item.value < -120 && lineBuf && !lineBuf.endsWith(" ")) {
              lineBuf += " ";
            }
          }
        }
      } else if (word === "T*") {
        flushLine();
      } else if (word === "Td" || word === "TD") {
        const ty = Number(tokens.pop()?.value ?? 0);
        tokens.pop();
        if (Math.abs(ty) > 0.5) flushLine();
        else if (lineBuf && !lineBuf.endsWith(" ")) lineBuf += " ";
      } else if (word === "Tm") {
        flushLine();
        tokens.length = 0;
      } else {
        tokens.push({ kind: "tok", value: word });
        if (tokens.length > 16) tokens.shift();
      }
    }
    flushLine();
  }
  return out.join("\n");
}

export function countPdfPages(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const latin = buf.toString("latin1");
  if (!latin.includes("%PDF")) return 0;

  // 1. Check /Type /Pages dictionaries for the root /Count N (take maximum /Count across Pages trees)
  let maxPagesCount = 0;
  const pagesObjRe = /<<[\s\S]{0,600}?\/Type\s*\/Pages\b[\s\S]{0,600}?>>/g;
  let pm;
  while ((pm = pagesObjRe.exec(latin)) !== null) {
    const cm = pm[0].match(/\/Count\s+(\d+)/);
    if (cm) {
      const n = Number(cm[1]);
      if (Number.isFinite(n) && n > maxPagesCount) maxPagesCount = n;
    }
  }
  if (maxPagesCount > 0) return maxPagesCount;

  // 2. Count individual /Type /Page objects (excluding /Type /Pages)
  const pageMatches = latin.match(/\/Type\s*\/Page(?!s)\b/g);
  if (pageMatches?.length) return pageMatches.length;

  return 0;
}

export function extractPdfText(buffer, { maxChars = 16000 } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const latin = buf.toString("latin1");
  if (!latin.includes("%PDF")) {
    return { ok: false, format: "pdf", pageCount: 0, pages: [], text: "", chars: 0, truncated: false, note: "Not a valid PDF header" };
  }

  let pageCount = countPdfPages(buf);
  const decodedStreams = [];
  const cmap = new Map();
  let cursor = 0;

  while (cursor < buf.length) {
    const sIdx = latin.indexOf("stream", cursor);
    if (sIdx < 0) break;
    const prevCh = sIdx > 0 ? latin[sIdx - 1] : "\n";
    // Ensure we matched the PDF keyword "stream" and not "endstream"
    if (prevCh === "d" && latin.slice(Math.max(0, sIdx - 3), sIdx) === "end") {
      cursor = sIdx + 6;
      continue;
    }
    let dataStart = sIdx + 6;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1;
    else {
      cursor = sIdx + 6;
      continue;
    }

    const eIdx = latin.indexOf("endstream", dataStart);
    if (eIdx < 0) break;
    let dataEnd = eIdx;
    while (dataEnd > dataStart && (buf[dataEnd - 1] === 0x0a || buf[dataEnd - 1] === 0x0d)) {
      dataEnd -= 1;
    }

    const headerWindow = latin.slice(Math.max(0, sIdx - 512), sIdx);
    const isFlate = /\/Filter\s*(?:\[[^\]]*\/FlateDecode[^\]]*\]|\/FlateDecode\b)/i.test(headerWindow);
    const isImage = /\/Subtype\s*\/Image\b/i.test(headerWindow);
    const isObjStm = /\/Type\s*\/ObjStm\b/i.test(headerWindow);

    if (!isImage) {
      const raw = buf.subarray(dataStart, dataEnd);
      let streamStr = "";
      if (isFlate) {
        try {
          streamStr = inflateSync(raw).toString("latin1");
        } catch {
          try {
            streamStr = inflateRawSync(raw).toString("latin1");
          } catch {
            streamStr = "";
          }
        }
      } else {
        streamStr = raw.toString("latin1");
      }

      if (streamStr) {
        // PDF 1.5+ compressed object streams can hold /Type /Pages /Count N
        if (isObjStm && pageCount === 0) {
          const pm = streamStr.match(/\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/);
          if (pm) pageCount = Math.max(pageCount, Number(pm[1]) || 0);
        }
        if (streamStr.includes("beginbfchar") || streamStr.includes("beginbfrange")) {
          parseCMapTable(streamStr, cmap);
        }
        if (streamStr.includes("BT") && streamStr.includes("ET")) {
          decodedStreams.push(streamStr);
        }
      }
    }

    cursor = eIdx + 9;
  }

  const pages = [];
  const chunks = [];
  for (let idx = 0; idx < decodedStreams.length; idx++) {
    const piece = extractTextFromPdfContentStream(decodedStreams[idx], cmap).trim();
    if (piece) {
      pages.push({ page: pages.length + 1, text: piece });
      chunks.push(piece);
    }
  }
  if (pageCount === 0 && pages.length > 0) pageCount = pages.length;

  const out = normalizeExtractedText(chunks.join("\n\n"), maxChars);
  return {
    ok: out.text.length > 0 || pageCount > 0,
    format: "pdf",
    pageCount,
    pages,
    ...out,
    ...(out.text.length === 0
      ? { note: "PDF has no extractable text streams (it may be scanned/image-only or encrypted)" }
      : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Legacy .doc (OLE2 binary) best-effort text extractor               */
/* ------------------------------------------------------------------ */

export function extractLegacyDocText(buffer, { maxChars = 16000 } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const runs = [];

  // Extract UTF-16LE readable runs (standard Word 97-2003 text storage)
  let current = "";
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const code = buf.readUInt16LE(i);
    if (code === 13 || code === 10 || code === 9 || (code >= 32 && code <= 126)) {
      current += code === 13 ? "\n" : String.fromCharCode(code);
    } else {
      if (current.trim().length >= 12 && /[a-zA-Z]{3,}/.test(current)) {
        runs.push(current.trim());
      }
      current = "";
    }
  }
  if (current.trim().length >= 12 && /[a-zA-Z]{3,}/.test(current)) runs.push(current.trim());

  // Fallback to ASCII runs if no UTF-16LE body was found
  if (!runs.length) {
    const ascii = buf.toString("latin1");
    const matches = ascii.match(/[\x20-\x7e\r\n\t]{16,}/g) || [];
    for (const m of matches) {
      if (/[a-zA-Z]{4,}/.test(m) && !/Microsoft|Root Entry|WordDocument|SummaryInformation/i.test(m)) {
        runs.push(m.trim());
      }
    }
  }

  const out = normalizeExtractedText(runs.join("\n"), maxChars);
  return {
    ok: out.text.length > 0,
    format: "doc",
    ...out,
    ...(out.text.length === 0 ? { note: "Could not extract readable text from legacy .doc file" } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Unified entry point                                                */
/* ------------------------------------------------------------------ */

export function isRichDocumentFile(fileName = "", mimeType = "") {
  const ext = extname(String(fileName || "")).toLowerCase();
  const mime = String(mimeType || "").toLowerCase();
  return (
    ext === ".pdf" ||
    ext === ".docx" ||
    ext === ".doc" ||
    mime === "application/pdf" ||
    mime === "application/msword" ||
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  );
}

export function extractDocumentText(input, { fileName = "", mimeType = "", maxChars = 16000 } = {}) {
  let buf;
  if (Buffer.isBuffer(input)) {
    buf = input;
  } else if (input instanceof Uint8Array) {
    buf = Buffer.from(input);
  } else if (typeof input === "string") {
    const stripped = input.replace(/^data:[^;]+;base64,/i, "");
    buf = Buffer.from(stripped, "base64");
  } else {
    return { ok: false, format: "unknown", text: "", chars: 0, truncated: false, note: "Unsupported input" };
  }

  const ext = extname(String(fileName || "")).toLowerCase();
  const mime = String(mimeType || "").toLowerCase();

  if (ext === ".docx" || mime.includes("wordprocessingml")) {
    return extractDocxText(buf, { maxChars });
  }
  if (ext === ".pdf" || mime === "application/pdf" || buf.subarray(0, 5).toString("latin1") === "%PDF-") {
    return extractPdfText(buf, { maxChars });
  }
  if (ext === ".doc" || mime === "application/msword") {
    return extractLegacyDocText(buf, { maxChars });
  }

  // Fallback plain UTF-8 text
  const raw = buf.toString("utf8");
  if (!raw.includes("\u0000")) {
    const out = normalizeExtractedText(raw, maxChars);
    return { ok: out.text.length > 0, format: "text", ...out };
  }
  return { ok: false, format: "binary", text: "", chars: 0, truncated: false, note: "Binary file" };
}
