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

import { bytesToString } from "../shared/util.js";

const MAX_TOKENS = 20_000;
const MAX_CODESPACES = 128;
const MAX_CID = 65_535;
const MAX_CACHED_CODES = 4096;
const MAX_CID_LOOKUPS = 2_000_000;
const CMAP_SECTIONS = new Set([
  "begincodespacerange",
  "begincidchar",
  "begincidrange",
  "beginnotdefchar",
  "beginnotdefrange",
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

function makeEncodingLookup(codespaces, mappings, parent, name) {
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
      if (codeInCMapRange(code, entry)) {
        winner = entry;
        break;
      }
    }
    const cid = winner
      ? winner.cid + sourceOffset(code, winner)
      : parent?.lookupCid(code, length);
    if (cache.size < MAX_CACHED_CODES) {
      cache.set(key, cid);
    }
    return cid;
  }
  return {
    codespaces,
    name,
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
function readPdfAEncodingCMap(bytes, parent = null, parentName = null) {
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
  let usesParent = false;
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
    } else if (token === "/CMapName" && tokens[i + 2] === "def") {
      const declared = readCMapName(tokens[i + 1]);
      if (literalEnds.length || name || !declared) {
        return null;
      }
      name = declared;
    } else if (token === "usecmap") {
      const base = readCMapName(tokens[i - 1]);
      if (
        literalEnds.length ||
        usesParent ||
        seenSection ||
        !parent ||
        !base ||
        base !== (parent.name ?? parentName) ||
        (parentName !== null && base !== parentName)
      ) {
        return null;
      }
      usesParent = true;
    } else if (
      /^(?:begin|end)(?:codespacerange|bfchar|bfrange|cidchar|cidrange|notdef|rearrangedfont|usematrix)/.test(
        token
      )
    ) {
      const codespace = token === "begincodespacerange";
      if (
        literalEnds.length ||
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
          const cid = /^\d+$/.test(tokens[at]) ? Number(tokens[at]) : -1;
          at++;
          const effective = parent?.codespaces ?? codespaces;
          const covered = effective.some(
            boundary =>
              boundary.length === space.length &&
              codeInCMapRange(space.low, boundary) &&
              codeInCMapRange(space.high, boundary)
          );
          const notdef = token.startsWith("beginnotdef");
          const lastCid = notdef ? cid : cid + sourceOffset(space.high, space);
          if (!covered || cid < 0 || lastCid > MAX_CID) {
            return null;
          }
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
      i = at;
    } else if (token === "usefont" && tokens[i - 1] !== "0") {
      return null;
    }
  }
  const effective = parent?.codespaces ?? codespaces;
  if (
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
  return makeEncodingLookup(effective, mappings, parent, name);
}

export {
  cmapRangesOverlap,
  codeInCMapRange,
  readCMapCode,
  readCMapName,
  readCMapRange,
  readPdfAEncodingCMap,
  tokenizeCMap,
};
