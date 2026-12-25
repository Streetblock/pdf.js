/* Copyright 2026 Streetblock
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { bytesToString, FormatError } from "../shared/util.js";
import { BinaryCMapReader } from "./binary_cmap.js";
import { getBuiltInCMapOrdering } from "./cmap.js";

const MAX_TOKENS = 20_000;
const MAX_CODESPACES = 128;
const MAX_CID = 65_535;
const MAX_CACHED_CODES = 4096;
const MAX_CID_LOOKUPS = 2_000_000;
const MAX_NAMED_PARENT_DEPTH = 8;
const MAX_PACKED_CMAP_BYTES = 1024 * 1024;
const CMAP_SECTIONS = new Set([
  "begincodespacerange",
  "begincidchar",
  "begincidrange",
  "beginnotdefchar",
  "beginnotdefrange",
]);
// Literal metadata and the customary dictionary scaffolding inside
// begincmap. Other executable names may introduce dynamic mappings.
const CMAP_OPERATORS = new Set([
  "def",
  "dict",
  "dup",
  "readonly",
  "currentdict",
  "usefont",
  "true",
  "false",
  "null",
]);

function tokenizeCMap(bytes) {
  const text = bytesToString(bytes);
  const lexer =
    /[\0\t\n\f\r ]+|%[^\r\n]*|\((?:\\[\s\S]|[^\\()])*\)|<<|>>|<[\da-f\0\t\n\f\r ]+>|\[|\]|[^\0\t\n\f\r <>()%[\]{}]+/giy;
  const tokens = [];
  while (lexer.lastIndex < text.length) {
    const token = lexer.exec(text)?.[0];
    if (!token || tokens.length >= MAX_TOKENS) {
      return null;
    }
    if (!/^[\0\t\n\f\r %]/.test(token)) {
      tokens.push(token);
    }
  }
  return tokens;
}

function readCMapCode(token) {
  if (!token?.startsWith("<") || !token.endsWith(">")) {
    return null;
  }
  const digits = token.slice(1, -1).replaceAll(/[\0\t\n\f\r ]/g, "");
  const length = digits.length / 2;
  return Number.isInteger(length) &&
    length >= 1 &&
    length <= 4 &&
    /^[\da-f]+$/i.test(digits)
    ? { code: parseInt(digits, 16), length }
    : null;
}

function readCMapRange(lowToken, highToken) {
  const first = readCMapCode(lowToken);
  const last = readCMapCode(highToken);
  if (!first || !last || first.length !== last.length) {
    return null;
  }
  const { code: low, length } = first;
  const { code: high } = last;
  for (let shift = 0; shift < length * 8; shift += 8) {
    if (((low >>> shift) & 255) > ((high >>> shift) & 255)) {
      return null;
    }
  }
  return { low, high, length };
}

function codeInCMapRange(code, { low, high, length }) {
  for (let shift = 0; shift < length * 8; shift += 8) {
    const byte = (code >>> shift) & 255;
    if (byte < ((low >>> shift) & 255) || byte > ((high >>> shift) & 255)) {
      return false;
    }
  }
  return true;
}

function cmapRangesOverlap(first, second) {
  // Two codespaces are ambiguous if one contains a prefix of the other.
  for (let i = 1; i <= Math.min(first.length, second.length); i++) {
    const a = (first.length - i) * 8;
    const b = (second.length - i) * 8;
    if (
      ((first.high >>> a) & 255) < ((second.low >>> b) & 255) ||
      ((second.high >>> b) & 255) < ((first.low >>> a) & 255)
    ) {
      return false;
    }
  }
  return true;
}

function readCMapName(token) {
  return /^\/[^/]+$/.test(token ?? "") ? token.slice(1) : null;
}

function sourceOffset(code, { low, high, length }) {
  // Multibyte source ranges enumerate their rectangular domain in byte order.
  let offset = 0;
  for (let shift = (length - 1) * 8; shift >= 0; shift -= 8) {
    const first = (low >>> shift) & 255;
    const last = (high >>> shift) & 255;
    offset = offset * (last - first + 1) + ((code >>> shift) & 255) - first;
  }
  return offset;
}

function makeEncodingLookup(codespaces, mappings, parent, name, ordering) {
  const spacesByLength = [[], [], [], []];
  for (const space of codespaces) {
    spacesByLength[space.length - 1].push(space);
  }
  const local = new Map();
  const wide = [[], [], [], []];
  for (const [index, mapping] of mappings.entries()) {
    const { low, high, length } = mapping;
    const prefix = low >>> 8;
    if (prefix !== high >>> 8) {
      wide[length - 1].push({ ...mapping, index });
      continue;
    }
    const key = length * 0x1000000 + prefix;
    const bucket = local.get(key) ?? [];
    bucket.push({ ...mapping, index });
    local.set(key, bucket);
  }
  const cache = new Map();
  let work = MAX_CID_LOOKUPS;
  const limitReached = Symbol("encoding lookup limit");
  function lookupCid(code, length) {
    const key = length * 0x100000000 + code;
    if (cache.has(key)) {
      return cache.get(key);
    }
    const bucket = local.get(length * 0x1000000 + (code >>> 8));
    let winner;
    for (let i = (bucket?.length ?? 0) - 1; i >= 0; i--) {
      if (--work < 0) {
        return limitReached;
      }
      const entry = bucket[i];
      if (code >= entry.low && code <= entry.high) {
        winner = entry;
        break;
      }
    }
    const ranges = wide[length - 1];
    for (let i = ranges.length - 1; i >= 0; i--) {
      if (--work < 0) {
        return limitReached;
      }
      const entry = ranges[i];
      if (winner && entry.index < winner.index) {
        break;
      }
      if (
        entry.linear
          ? code >= entry.low && code <= entry.high
          : codeInCMapRange(code, entry)
      ) {
        winner = entry;
        break;
      }
    }
    let cid;
    if (winner) {
      const offset = winner.linear
        ? code - winner.low
        : sourceOffset(code, winner);
      cid = winner.cid + offset;
    } else {
      cid = parent?.lookupCid(code, length);
    }
    if (cache.size < MAX_CACHED_CODES) {
      cache.set(key, cid);
    }
    return cid;
  }
  return {
    codespaces,
    name,
    ordering,
    lookupCid,
    readCode(text, offset) {
      let code = 0;
      for (
        let length = 1;
        length <= 4 && offset + length <= text.length;
        length++
      ) {
        const byte = text.charCodeAt(offset + length - 1);
        if (byte > 255) {
          return null;
        }
        code = code * 256 + byte;
        if (
          spacesByLength[length - 1].some(range => codeInCMapRange(code, range))
        ) {
          const cid = lookupCid(code, length);
          return typeof cid === "symbol" ? null : { code, length, cid };
        }
      }
      return null;
    },
  };
}

// Inspect the embedded CMap as data rather than executing a PostScript
// program or asking PDF.js to recover missing glyph codes.
function readCMapCidSystemInfo(tokens, start, end) {
  const literal = tokens[start] === "<<";
  const dictionary =
    tokens[start + 1] === "dict" &&
    tokens[start + 2] === "dup" &&
    tokens[start + 3] === "begin";
  if (!literal && !dictionary) {
    return null;
  }
  const entries = new Map();
  const close = tokens.indexOf(literal ? ">>" : "end", start);
  if (close === -1 || close >= end) {
    return null;
  }
  for (let i = start + (literal ? 1 : 4); i < close; i += literal ? 2 : 3) {
    const key = tokens[i];
    if (
      i + 1 >= close ||
      entries.has(key) ||
      (!literal && tokens[i + 2] !== "def")
    ) {
      return null;
    }
    entries.set(key, tokens[i + 1]);
  }
  const registry = /^\(([\w.-]+)\)$/.exec(entries.get("/Registry"))?.[1];
  const ordering = /^\(([\w.-]+)\)$/.exec(entries.get("/Ordering"))?.[1];
  const supplement = /^\d+$/.test(entries.get("/Supplement"))
    ? Number(entries.get("/Supplement"))
    : NaN;
  return registry && ordering && Number.isSafeInteger(supplement)
    ? { registry, ordering, supplement }
    : null;
}

// A PostScript integer may have a leading plus or use radix#digits. Never
// truncate a destination or the end of a range to a signed 32-bit value.
function readCid(token) {
  if (/^\+?\d+$/.test(token)) {
    // Even a decimal outside the exact numeric range unambiguously
    // exceeds MAX_CID. Never print an inexact value as the measured CID.
    return Number(token);
  }
  const radix = /^(\d{1,2})#([\da-z]+)$/i.exec(token);
  const base = Number(radix?.[1]);
  if (!radix || base < 2 || base > 36) {
    return null;
  }
  let value = 0;
  for (const digit of radix[2]) {
    const n = parseInt(digit, 36);
    value = value * base + n;
    // Radix integers are bit patterns. Do not treat a negative value
    // (high bit set) as an oversized positive CID.
    if (n >= base || value > 0x7fffffff) {
      return null;
    }
  }
  return value;
}

function parseEncoding(bytes, parent, parentName, bounds) {
  const tokens = tokenizeCMap(bytes);
  const start = tokens?.indexOf("begincmap") ?? -1;
  const end = tokens?.indexOf("endcmap") ?? -1;
  if (
    start < 0 ||
    end <= start ||
    tokens.lastIndexOf("begincmap") !== start ||
    tokens.lastIndexOf("endcmap") !== end
  ) {
    return null;
  }
  const mappings = [];
  const codespaces = [];
  const literalEnds = [];
  let name = null;
  let declaredCidSystem;
  let writingMode;
  let dictionaryDepth = 0;
  let usesParent = false;
  let validBase = true;
  let usable = true;
  let seenSection = false;
  let seenMapping = false;
  for (let i = start + 1; i < end; i++) {
    const token = tokens[i];
    if (token === "<<" || token === "[") {
      literalEnds.push(token === "<<" ? ">>" : "]");
    } else if (token === ">>" || token === "]") {
      if (literalEnds.pop() !== token) {
        return null;
      }
    } else if (token === "begin" && !literalEnds.length) {
      dictionaryDepth++;
    } else if (token === "end" && !literalEnds.length) {
      if (--dictionaryDepth < 0) {
        return null;
      }
    } else if (token === "/WMode" && !literalEnds.length && !dictionaryDepth) {
      // Only a unique literal assignment is evidence. Dynamic definitions
      // and duplicates leave the comparison open without losing the map.
      const value = tokens[i + 1];
      writingMode =
        writingMode === undefined &&
        tokens[i + 2] === "def" &&
        /^[+-]?\d+$/.test(value)
          ? Number(value)
          : null;
    } else if (token === "/CIDSystemInfo" && !literalEnds.length) {
      declaredCidSystem =
        declaredCidSystem === undefined
          ? readCMapCidSystemInfo(tokens, i + 1, end)
          : null;
    } else if (token === "/CMapName" && tokens[i + 2] === "def") {
      const declared = readCMapName(tokens[i + 1]);
      if (literalEnds.length || name || !declared) {
        return null;
      }
      name = declared;
    } else if (token === "usecmap") {
      const base = readCMapName(tokens[i - 1]);
      if (literalEnds.length || usesParent || seenSection || !base) {
        return null;
      }
      // Even if inheritance is broken, a complete local section can
      // independently prove the presence of a prohibited literal CID.
      validBase =
        !!parent &&
        base === (parent.name ?? parentName) &&
        (parentName === null || base === parentName);
      usesParent = true;
    } else if (
      /^(?:begin|end)(?:codespacerange|bfchar|bfrange|cidchar|cidrange|notdef|rearrangedfont|usematrix)/.test(
        token
      )
    ) {
      const codespace = token === "begincodespacerange";
      if (
        literalEnds.length ||
        dictionaryDepth ||
        !CMAP_SECTIONS.has(token) ||
        (codespace && (usesParent || seenMapping))
      ) {
        return null;
      }
      seenSection = true;
      seenMapping ||= !codespace;
      const rows = /^\d+$/.test(tokens[i - 1]) ? Number(tokens[i - 1]) : -1;
      let at = i + 1;
      if (rows < 0 || rows > (end - at) / 2) {
        return null;
      }
      const range = codespace || token.endsWith("range");
      let lower = -1,
        upper = -1;
      for (let row = 0; row < rows; row++) {
        const low = tokens[at++];
        const space = readCMapRange(low, range ? tokens[at++] : low);
        if (!space) {
          return null;
        }
        if (codespace) {
          if (
            codespaces.length >= MAX_CODESPACES ||
            codespaces.some(previous => cmapRangesOverlap(previous, space))
          ) {
            return null;
          }
          codespaces.push(space);
        } else {
          const cid = readCid(tokens[at++]);
          if (cid === null) {
            return null;
          }
          const effective = parent?.codespaces ?? codespaces;
          const covered =
            validBase &&
            effective.some(
              boundary =>
                boundary.length === space.length &&
                codeInCMapRange(space.low, boundary) &&
                codeInCMapRange(space.high, boundary)
            );
          const notdef = token.startsWith("beginnotdef");
          // Adobe TN 5014, pp. 73–76: notdefrange has a constant target.
          // For cidrange across byte boundaries, the rectangular and
          // linear readings may disagree (PDF Association issue 838).
          // Compute both bounds without expanding any range. Outside the
          // declared codespace only the literal CID is conclusive.
          const increment = !notdef && covered;
          const lastCid =
            cid + (increment ? sourceOffset(space.high, space) : 0);
          const linear = cid + (increment ? space.high - space.low : 0);
          lower = Math.max(lower, lastCid);
          upper = Math.max(upper, linear);
          usable &&= covered && lastCid <= MAX_CID;
          // notdef mappings are a glyph fallback, not an original code-to-CID
          // binding for Unicode inference.
          if (!notdef) {
            mappings.push({ ...space, cid });
          }
        }
      }
      if (at >= end || tokens[at] !== `end${token.slice(5)}`) {
        return null;
      }
      // Commit evidence only from complete sections. Later overrides
      // change lookup precedence, not what the file contains.
      bounds.lower = Math.max(bounds.lower, lower);
      bounds.upper = Math.max(bounds.upper, upper);
      i = at;
    } else if (token === "usefont") {
      if (tokens[i - 1] !== "0") {
        return null;
      }
    } else if (
      !CMAP_OPERATORS.has(token) &&
      !/^[/(<]/.test(token) &&
      !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(token)
    ) {
      bounds.complete = false;
    }
  }
  const effective = parent?.codespaces ?? codespaces;
  if (
    !validBase ||
    !usable ||
    !effective.length ||
    literalEnds.length ||
    (parent &&
      codespaces.length &&
      (codespaces.length !== effective.length ||
        !codespaces.every(space =>
          effective.some(
            inherited =>
              inherited.length === space.length &&
              inherited.low === space.low &&
              inherited.high === space.high
          )
        )))
  ) {
    return null;
  }
  const lookup = makeEncodingLookup(
    effective,
    mappings,
    parent,
    name,
    parent?.ordering ?? null
  );
  lookup.declaredCidSystem = declaredCidSystem;
  if (dictionaryDepth) {
    writingMode = null;
    bounds.complete = false;
  }
  lookup.writingMode = writingMode === undefined ? 0 : writingMode;
  return lookup;
}

// Keep validation separate from glyph lookup: a CMap with an excessive CID
// must never supply a mapping for rendering, width or Unicode checks.
function inspectPdfAEncodingCMap(bytes, parent = null, parentName = null) {
  const bounds = { lower: -1, upper: -1, complete: true };
  const map = parseEncoding(bytes, parent, parentName, bounds);
  const { lower, upper } = bounds;
  if (lower > MAX_CID) {
    const value = Number.isSafeInteger(lower)
      ? `at least ${lower}`
      : "above 65535";
    return {
      map: null,
      status: "fail",
      detail: `The Encoding CMap contains a CID ${value} (limit 65535).`,
    };
  }
  if (!map || !bounds.complete || upper > MAX_CID) {
    return {
      map,
      status: "unknown",
      detail:
        map && bounds.complete
          ? `The maximum CID may range from ${lower} to ${upper} across byte boundaries.`
          : "The CID mappings could not be fully established.",
    };
  }
  return {
    map,
    status: "pass",
    detail:
      upper < 0
        ? "No local CID mappings exceed 65535."
        : `The local CID values are at most ${upper} (limit 65535).`,
  };
}

// ISO 32000-1 Table 120 restricts WMode to 0 or 1. PDF/A-3 6.2.11.3.3
// separately requires the two integers to agree. A missing dictionary
// entry defaults to horizontal. An unreadable reference does not.
function checkPdfACMapWMode(map, dictionaryMode) {
  const mode = dictionaryMode ?? 0;
  const stream = map?.writingMode;
  const knownDictionary = typeof mode !== "symbol";
  const knownStream = Number.isInteger(stream);
  const invalid =
    (knownDictionary && mode !== 0 && mode !== 1) ||
    (knownStream && stream !== 0 && stream !== 1);
  let domain = "unknown";
  if (invalid) {
    domain = "fail";
  } else if (knownDictionary && knownStream) {
    domain = "pass";
  }
  // Avoid asserting equality after loss of integer precision.
  let agreement = "unknown";
  if (knownDictionary && !Number.isInteger(mode)) {
    agreement = "fail";
  } else if (Number.isSafeInteger(mode) && Number.isSafeInteger(stream)) {
    agreement = mode === stream ? "pass" : "fail";
  }
  return { domain, agreement };
}

// The packed reader preserves the encoded source width. The general CMap
// lookup used for rendering stores only numeric keys and can lose that width.
async function readPdfANamedEncodingCMap(
  name,
  fetchBuiltInCMap,
  ancestors = new Set()
) {
  if (name === "Identity-H" || name === "Identity-V") {
    const identity = { low: 0, high: MAX_CID, length: 2 };
    return makeEncodingLookup(
      [identity],
      [{ ...identity, cid: 0 }],
      null,
      name,
      null
    );
  }
  const ordering = getBuiltInCMapOrdering(name);
  if (
    !ordering ||
    !fetchBuiltInCMap ||
    ancestors.has(name) ||
    ancestors.size >= MAX_NAMED_PARENT_DEPTH
  ) {
    return null;
  }
  try {
    const { cMapData, isCompressed } = await fetchBuiltInCMap(name);
    if (
      !isCompressed ||
      !(cMapData instanceof Uint8Array) ||
      cMapData.length < 2 ||
      cMapData.length > MAX_PACKED_CMAP_BYTES
    ) {
      return null;
    }
    const codespaces = [];
    const mappings = [];
    const collector = {
      addCodespaceRange(length, low, high) {
        const range = { low, high, length };
        if (
          length < 1 ||
          length > 4 ||
          !codeInCMapRange(low, range) ||
          codespaces.length >= MAX_CODESPACES ||
          codespaces.some(previous => cmapRangesOverlap(previous, range))
        ) {
          throw new FormatError("Invalid packed Encoding CMap codespace.");
        }
        codespaces.push(range);
      },
      mapCidRange(low, high, cid, length) {
        if (
          !Number.isInteger(cid) ||
          length < 1 ||
          length > 4 ||
          high < low ||
          cid < 0 ||
          cid + high - low > MAX_CID
        ) {
          throw new FormatError("Invalid packed Encoding CMap CID mapping.");
        }
        // The compressor writes numeric runs, which can span byte boundaries.
        mappings.push({ low, high, length, cid, linear: true });
      },
      mapOne(code, cid, length) {
        this.mapCidRange(code, code, cid, length);
      },
      mapBfRange() {
        throw new FormatError("Unexpected Unicode range in an Encoding CMap.");
      },
    };
    let parentName = null;
    await new BinaryCMapReader().process(cMapData, collector, base => {
      parentName = base;
    });
    let parent = null;
    if (parentName !== null) {
      ancestors.add(name);
      parent = await readPdfANamedEncodingCMap(
        parentName,
        fetchBuiltInCMap,
        ancestors
      );
      if (!parent || parent.ordering !== ordering) {
        return null;
      }
    }
    const effective = codespaces.length ? codespaces : parent?.codespaces;
    return effective
      ? makeEncodingLookup(effective, mappings, parent, name, ordering)
      : null;
  } catch {
    return null;
  }
}

export {
  checkPdfACMapWMode,
  cmapRangesOverlap,
  codeInCMapRange,
  inspectPdfAEncodingCMap,
  readCMapCode,
  readCMapName,
  readCMapRange,
  readPdfANamedEncodingCMap,
  tokenizeCMap,
};
