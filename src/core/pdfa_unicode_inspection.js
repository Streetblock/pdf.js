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

import {
  cmapRangesOverlap,
  codeInCMapRange,
  readCMapCode,
  readCMapName,
  readCMapRange,
  tokenizeCMap,
} from "./pdfa_encoding_inspection.js";
import { CMapFactory } from "./cmap.js";
import { Name } from "./primitives.js";

const MAX_DESTINATION_BYTES = 512;
const utf16 = new TextDecoder("utf-16be", { fatal: true, ignoreBOM: true });
// Latest supplements covered by the PDF.js Adobe UCS2 resources. An absent
// entry in a newer supplement is inconclusive with these tables.
const CID_UNICODE_SUPPLEMENTS = new Map([
  ["GB1", 5],
  ["CNS1", 6],
  ["Japan1", 6],
  ["Korea1", 2],
]);

function adobeCidUnicodeSupplement(ordering) {
  return CID_UNICODE_SUPPLEMENTS.get(ordering);
}

async function readAdobeCidUnicodeTable(ordering, fetchBuiltInCMap) {
  if (!CID_UNICODE_SUPPLEMENTS.has(ordering) || !fetchBuiltInCMap) {
    return null;
  }
  try {
    const cmap = await CMapFactory.create({
      encoding: Name.get(`Adobe-${ordering}-UCS2`),
      fetchBuiltInCMap,
    });
    if (
      cmap.numCodespaceRanges !== 1 ||
      cmap.codespaceRanges[1]?.[0] !== 0 ||
      cmap.codespaceRanges[1]?.[1] !== 0xffff ||
      !cmap.length
    ) {
      return null;
    }
    return cid => {
      const bytes = cmap.lookup(cid);
      if (bytes === undefined) {
        return undefined;
      }
      if (
        typeof bytes !== "string" ||
        !bytes.length ||
        bytes.length % 2 ||
        bytes.length > MAX_DESTINATION_BYTES
      ) {
        return null;
      }
      try {
        return utf16.decode(Uint8Array.from(bytes, byte => byte.charCodeAt(0)));
      } catch {
        return null;
      }
    };
  } catch {
    // Missing local assets leave the fallback unverified.
    return null;
  }
}

function hex(token) {
  return /^<[\da-f\0\t\n\f\r ]+>$/i.test(token ?? "")
    ? token.slice(1, -1).replaceAll(/[\0\t\n\f\r ]/g, "")
    : "";
}

function unicodeDestination(token) {
  const digits = hex(token);
  if (
    !digits.length ||
    digits.length % 4 ||
    digits.length > 2 * MAX_DESTINATION_BYTES
  ) {
    return undefined;
  }
  try {
    return utf16.decode(
      Uint8Array.from(digits.match(/../g), byte => parseInt(byte, 16))
    );
  } catch {
    return undefined;
  }
}

function readRangeDestination(tokens, index, span) {
  if (tokens[index] === "[") {
    const close = index + span + 2;
    if (tokens[close] !== "]") {
      return null;
    }
    const values = tokens.slice(index + 1, close).map(unicodeDestination);
    return values.includes(undefined) ? null : { next: close + 1, values };
  }
  const value = unicodeDestination(tokens[index]);
  if (
    value === undefined ||
    (value.charCodeAt(value.length - 1) & 255) + span > 255
  ) {
    return null;
  }
  return { next: index + 1, value };
}

function overlappingCodespaces(codespaces) {
  return codespaces.some((space, i) =>
    codespaces.slice(i + 1).some(other => cmapRangesOverlap(space, other))
  );
}

function sameCodespaces(codespaces, inherited) {
  return (
    codespaces.length === inherited.length &&
    codespaces.every(
      ({ low, high, length }, i) =>
        low === inherited[i].low &&
        high === inherited[i].high &&
        length === inherited[i].length
    )
  );
}

function effectiveMappingRanges(mappings) {
  const sorted = mappings.slice().sort((a, b) => a.low - b.low);
  if (sorted.every(({ low }, i) => !i || low > sorted[i - 1].high)) {
    return sorted;
  }
  // Adobe TN 5014, 5.2: later mapping definitions win. Track the winning
  // definition within each final source byte range, then keep disjoint ranges
  // rather than expanding destination strings for all the possible codes.
  const rows = new Map();
  for (const [index, { low, high }] of mappings.entries()) {
    // Both endpoints of an accepted mapping share the first source byte.
    const prefix = low >>> 8;
    let winners = rows.get(prefix);
    if (!winners) {
      winners = new Uint16Array(256);
      rows.set(prefix, winners);
    }
    winners.fill(index + 1, low & 255, (high & 255) + 1);
  }
  const ranges = [];
  for (const prefix of [...rows.keys()].sort((a, b) => a - b)) {
    const winners = rows.get(prefix);
    const origin = prefix * 256;
    for (let first = 0; first < winners.length;) {
      const winner = winners[first];
      let end = first + 1;
      while (winners[end] === winner) {
        end++;
      }
      if (winner) {
        ranges.push({
          low: origin + first,
          high: origin + end - 1,
          original: mappings[winner - 1],
        });
      }
      first = end;
    }
  }
  return ranges;
}

function lookupMapping(mappings, code) {
  let first = 0;
  let last = mappings.length - 1;
  while (first <= last) {
    const index = (first + last) >> 1;
    const range = mappings[index];
    const { low, high } = range;
    if (code < low) {
      last = index - 1;
    } else if (code > high) {
      first = index + 1;
    } else {
      const { low: source, value, values } = range.original ?? range;
      const offset = code - source;
      if (values) {
        return values[offset];
      }
      return offset
        ? value.slice(0, -1) +
            String.fromCharCode(value.charCodeAt(value.length - 1) + offset)
        : value;
    }
  }
  return undefined;
}

// Rendering parsers can recover usable text from an incomplete CMap. A missing
// entry can establish a PDF/A violation only within a fully read mapping.
function readPdfAUnicodeMap(bytes, parent = null, parentName = null) {
  const tokens = tokenizeCMap(bytes);
  if (!tokens) {
    return null;
  }

  const start = tokens.indexOf("begincmap");
  const end = tokens.indexOf("endcmap");
  if (
    start < 0 ||
    end <= start ||
    tokens.lastIndexOf("begincmap") !== start ||
    tokens.lastIndexOf("endcmap") !== end
  ) {
    return null;
  }
  const codespaces = [];
  const mappings = [];
  const literalEnds = [];
  let name = null;
  let useCMapName = null;
  let seenSection = false;
  let seenMapping = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if ((i === start || i === end) && literalEnds.length) {
      return null;
    }
    if (token === "<<" || token === "[") {
      literalEnds.push(token === "<<" ? ">>" : "]");
    } else if (token === ">>" || token === "]") {
      if (literalEnds.pop() !== token) {
        return null;
      }
    } else if (token === "/CMapName" && tokens[i + 2] === "def") {
      const declared = readCMapName(tokens[i + 1]);
      if (i <= start || i >= end || literalEnds.length || name || !declared) {
        return null;
      }
      name = declared;
    } else if (token === "usecmap") {
      if (
        i <= start + 1 ||
        i >= end ||
        literalEnds.length ||
        seenSection ||
        useCMapName
      ) {
        return null;
      }
      useCMapName = readCMapName(tokens[i - 1]);
      if (!useCMapName) {
        return null;
      }
    }
    if (
      !/^(?:begin|end)(?:codespacerange|bfchar|bfrange|cidchar|cidrange|notdef)/.test(
        token
      )
    ) {
      continue;
    }
    const codespace = token === "begincodespacerange";
    const range = token === "beginbfrange";
    if (
      i <= start ||
      i >= end ||
      literalEnds.length ||
      (!codespace && !range && token !== "beginbfchar") ||
      (codespace && seenMapping)
    ) {
      return null;
    }
    seenSection = true;
    seenMapping ||= !codespace;
    const count = /^\d+$/.test(tokens[i - 1]) ? Number(tokens[i - 1]) : -1;
    let cursor = i + 1;
    if (count < 0 || count > (end - cursor) / 2) {
      return null;
    }
    for (let row = 0; row < count; row++) {
      if (codespace) {
        const space = readCMapRange(tokens[cursor++], tokens[cursor++]);
        if (!space || codespaces.length >= 32) {
          return null;
        }
        codespaces.push(space);
        continue;
      }
      const first = readCMapCode(tokens[cursor++]);
      if (!first) {
        return null;
      }
      const { code: low, length } = first;
      if (range) {
        const last = readCMapCode(tokens[cursor++]);
        // A range spanning leading bytes may need multidimensional decoding.
        if (
          last?.length !== length ||
          last.code < low ||
          last.code >>> 8 !== low >>> 8
        ) {
          return null;
        }
        const high = last.code;
        const destination = readRangeDestination(tokens, cursor, high - low);
        if (!destination) {
          return null;
        }
        const { next, value, values } = destination;
        mappings.push({ low, high, value, values, length });
        cursor = next;
      } else {
        const value = unicodeDestination(tokens[cursor++]);
        if (value === undefined) {
          return null;
        }
        mappings.push({ low, high: low, value, length });
      }
    }
    if (cursor >= end || tokens[cursor] !== `end${token.slice(5)}`) {
      return null;
    }
    i = cursor;
  }

  // A text usecmap must be corroborated by the resolved /UseCMap stream
  // (ISO 32000-1, 9.7.5.4) and cannot redefine the parent's codespace.
  if (
    literalEnds.length ||
    (useCMapName &&
      (!parent ||
        useCMapName !== (parent.name ?? parentName) ||
        (parentName !== null && useCMapName !== parentName) ||
        codespaces.length))
  ) {
    return null;
  }
  codespaces.sort((a, b) => a.length - b.length || a.low - b.low);
  const effectiveCodespaces = parent?.codespaces ?? codespaces;
  if (
    !effectiveCodespaces.length ||
    overlappingCodespaces(codespaces) ||
    (parent &&
      codespaces.length &&
      !sameCodespaces(codespaces, effectiveCodespaces)) ||
    mappings.some(
      ({ low, high, length }) =>
        !effectiveCodespaces.some(
          space =>
            space.length === length &&
            codeInCMapRange(low, space) &&
            codeInCMapRange(high, space)
        )
    )
  ) {
    return null;
  }
  const byLength = [];
  for (const mapping of mappings) {
    (byLength[mapping.length] ??= []).push(mapping);
  }
  const ranges = byLength.map(effectiveMappingRanges);
  return {
    name,
    codespaces: effectiveCodespaces,
    contains: (code, length) =>
      effectiveCodespaces.some(
        space => space.length === length && codeInCMapRange(code, space)
      ),
    lookup: (code, length) =>
      lookupMapping(ranges[length] ?? [], code) ?? parent?.lookup(code, length),
  };
}

export {
  adobeCidUnicodeSupplement,
  readAdobeCidUnicodeTable,
  readPdfAUnicodeMap,
};
