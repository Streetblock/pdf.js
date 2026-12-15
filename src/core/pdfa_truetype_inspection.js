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

import { getGlyphsUnicode, isAdobeGlyphName } from "./glyphlist.js";
import { MacRomanEncoding, StandardEncoding } from "./encodings.js";
import { MacStandardGlyphOrdering } from "./fonts_utils.js";

const MAX_SFNT_TABLES = 256;
const MAX_CMAP_RECORDS = 256;
const WINDOWS_SYMBOL_PAGES = new Set([0x00, 0xf0, 0xf1, 0xf2]);
const macintosh = new TextDecoder("macintosh");

// ISO 32000-1, Table 115: these Macintosh Roman glyph names differ from
// those in the PDF MacRomanEncoding array.
const macGlyphNames = MacRomanEncoding.slice();
for (const [code, name] of [
  [173, "notequal"],
  [176, "infinity"],
  [178, "lessequal"],
  [179, "greaterequal"],
  [182, "partialdiff"],
  [183, "summation"],
  [184, "product"],
  [185, "pi"],
  [186, "integral"],
  [189, "Omega"],
  [195, "radical"],
  [197, "approxequal"],
  [198, "Delta"],
  [215, "lozenge"],
  [219, "Euro"],
  [240, "apple"],
]) {
  macGlyphNames[code] = name;
}

function sfntSignature(bytes) {
  return (
    (bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0) ||
    (bytes[0] === 0x74 &&
      bytes[1] === 0x72 &&
      bytes[2] === 0x75 &&
      bytes[3] === 0x65)
  );
}

function readSfntTables(bytes) {
  if (bytes.length < 12 || !sfntSignature(bytes)) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(4);
  if (!count || count > MAX_SFNT_TABLES || 12 + count * 16 > bytes.length) {
    return null;
  }
  const tables = new Map();
  for (let i = 0; i < count; i++) {
    const offset = 12 + i * 16;
    const tag = String.fromCharCode(...bytes.subarray(offset, offset + 4));
    const start = view.getUint32(offset + 8);
    const length = view.getUint32(offset + 12);
    if (start + length > bytes.length || tables.has(tag)) {
      return null;
    }
    tables.set(tag, new DataView(view.buffer, view.byteOffset + start, length));
  }
  return tables;
}

// Check the original glyph index. Empty glyph ranges are permitted (e.g.
// space). No renderer-repaired sfnt is consulted.
function readGlyphCount(tables) {
  const head = tables?.get("head"),
    maxp = tables?.get("maxp"),
    loca = tables?.get("loca"),
    glyf = tables?.get("glyf");
  if (
    !head ||
    head.byteLength < 54 ||
    !maxp ||
    maxp.byteLength < 6 ||
    !loca ||
    !glyf
  ) {
    return null;
  }
  const count = maxp.getUint16(4);
  const format = head.getInt16(50);
  const size = format === 0 ? 2 : 4;
  if (
    !count ||
    (format !== 0 && format !== 1) ||
    loca.byteLength < (count + 1) * size
  ) {
    return null;
  }
  let previous = 0;
  for (let i = 0; i <= count; i++) {
    const offset = i * size;
    const next =
      format === 0 ? 2 * loca.getUint16(offset) : loca.getUint32(offset);
    if (
      next < previous ||
      next > glyf.byteLength ||
      (next !== previous && next - previous < 10)
    ) {
      return null;
    }
    previous = next;
  }
  return count;
}

function trueTypeGlyphCount(bytes) {
  return readGlyphCount(readSfntTables(bytes));
}

function readFormat4(view, windowsSymbol) {
  const count = view.getUint16(6) / 2;
  const startAt = 16 + 2 * count;
  const deltaAt = startAt + 2 * count;
  const offsetAt = deltaAt + 2 * count;
  const glyphsAt = offsetAt + 2 * count;
  if (
    !Number.isInteger(count) ||
    count === 0 ||
    glyphsAt > view.byteLength ||
    view.getUint16(startAt - 2) !== 0
  ) {
    return null;
  }
  let previous = -1;
  let symbolPage;
  for (let i = 0; i < count; i++) {
    const start = view.getUint16(startAt + 2 * i);
    const end = view.getUint16(14 + 2 * i);
    const offset = view.getUint16(offsetAt + 2 * i);
    const firstGlyph = offsetAt + 2 * i + offset;
    if (
      start <= previous ||
      end < start ||
      (offset &&
        (offset % 2 ||
          firstGlyph < glyphsAt ||
          firstGlyph + 2 * (end - start + 1) > view.byteLength)) ||
      (i === count - 1 && (start !== 0xffff || end !== 0xffff))
    ) {
      return null;
    }
    if (windowsSymbol && start !== 0xffff) {
      const page = start >>> 8;
      if (
        !WINDOWS_SYMBOL_PAGES.has(page) ||
        page !== end >>> 8 ||
        (symbolPage !== undefined && symbolPage !== page)
      ) {
        return null;
      }
      symbolPage = page;
    }
    previous = end;
  }
  function lookup(code) {
    let low = 0;
    let high = count - 1;
    while (low <= high) {
      const i = (low + high) >>> 1;
      const start = view.getUint16(startAt + 2 * i);
      const end = view.getUint16(14 + 2 * i);
      if (code < start) {
        high = i - 1;
      } else if (code > end) {
        low = i + 1;
      } else {
        const delta = view.getInt16(deltaAt + 2 * i);
        const offset = view.getUint16(offsetAt + 2 * i);
        if (!offset) {
          return (code + delta) & 0xffff;
        }
        const gid = view.getUint16(
          offsetAt + 2 * i + offset + 2 * (code - start)
        );
        return gid ? (gid + delta) & 0xffff : 0;
      }
    }
    return 0;
  }
  if (!windowsSymbol) {
    return lookup;
  }
  // ISO 32000-1, 9.6.6.4: a (3, 0) subtable prefixes all PDF bytes
  // with the high byte of its one symbol page. FFFF is only a terminator.
  return lookup(0xffff) === 0
    ? code => lookup(((symbolPage ?? 0) << 8) | code)
    : null;
}

function readCmapSubtable(cmap, offset, kind) {
  if (offset + 6 > cmap.byteLength) {
    return null;
  }
  const format = cmap.getUint16(offset);
  const length = cmap.getUint16(offset + 2);
  if (offset + length > cmap.byteLength || cmap.getUint16(offset + 4) !== 0) {
    return null;
  }
  const view = new DataView(cmap.buffer, cmap.byteOffset + offset, length);
  if (format === 4 && length >= 24 && length % 2 === 0) {
    return readFormat4(view, kind === "symbol");
  }
  if (kind === "mac" && format === 0 && length === 262) {
    return code => (code < 256 ? view.getUint8(6 + code) : 0);
  }
  if (kind === "mac" && format === 6 && length >= 10) {
    const start = view.getUint16(6);
    const count = view.getUint16(8);
    if (length === 10 + count * 2 && start + count <= 256) {
      return code =>
        code >= start && code < start + count
          ? view.getUint16(10 + 2 * (code - start))
          : 0;
    }
  }
  return null;
}

function readCmapDirectory(cmap) {
  if (!cmap || cmap.byteLength < 4 || cmap.getUint16(0) !== 0) {
    return null;
  }
  const count = cmap.getUint16(2);
  const directoryEnd = 4 + 8 * count;
  if (!count || count > MAX_CMAP_RECORDS || directoryEnd > cmap.byteLength) {
    return null;
  }
  let mac, symbol, windows;
  for (let at = 4; at < directoryEnd; at += 8) {
    const platform = cmap.getUint16(at);
    const encoding = cmap.getUint16(at + 2);
    const offset = cmap.getUint32(at + 4);
    if (platform === 1 && encoding === 0) {
      mac = mac === undefined ? offset : null;
    } else if (platform === 3 && encoding === 0) {
      symbol = symbol === undefined ? offset : null;
    } else if (platform === 3 && encoding === 1) {
      windows = windows === undefined ? offset : null;
    }
  }
  return { directoryEnd, mac, symbol, windows };
}

function readCmap(cmap, nativeEncoding) {
  const directory = readCmapDirectory(cmap);
  if (!directory || (nativeEncoding && directory.symbol !== undefined)) {
    // The Windows Symbol code does not establish a Unicode value.
    return null;
  }
  const { directoryEnd, mac, windows } = directory;
  const usesMac = nativeEncoding || windows === undefined;
  const offset = usesMac ? mac : windows;
  if (offset === undefined) {
    return undefined;
  }
  if (offset === null || offset < directoryEnd) {
    return null;
  }
  const lookup = readCmapSubtable(cmap, offset, usesMac ? "mac" : "windows");
  return lookup && { lookup, usesMac };
}

function readPostGlyphs(post, count) {
  if (!post) {
    return new Map();
  }
  const length = post.byteLength;
  if (length < 32) {
    return null;
  }
  const version = post.getUint32(0);
  const glyphs = new Map();
  if (version === 0x00030000 && length === 32) {
    return glyphs;
  }
  if (
    version === 0x00010000 &&
    length === 32 &&
    count === MacStandardGlyphOrdering.length
  ) {
    return new Map(MacStandardGlyphOrdering.map((name, gid) => [name, gid]));
  }
  if (
    version !== 0x00020000 ||
    length < 34 + 2 * count ||
    post.getUint16(32) !== count
  ) {
    return null;
  }
  const standardCount = MacStandardGlyphOrdering.length;
  const customNames = [];
  let start = 34 + 2 * count;
  while (start < length && customNames.length + standardCount < 32768) {
    const size = post.getUint8(start++);
    if (!size || size > 63 || start + size > length) {
      return null;
    }
    const bytes = new Uint8Array(post.buffer, post.byteOffset + start, size);
    if (bytes.some(byte => byte < 33 || byte > 126)) {
      return null;
    }
    customNames.push(String.fromCharCode(...bytes));
    start += size;
  }
  if (start !== length) {
    return null;
  }
  for (let gid = 0; gid < count; gid++) {
    const index = post.getUint16(34 + gid * 2);
    const name =
      index < standardCount
        ? MacStandardGlyphOrdering[index]
        : customNames[index - standardCount];
    if (!name) {
      return null;
    }
    glyphs.set(name, glyphs.has(name) ? null : gid);
  }
  return glyphs;
}

function readOriginalTrueType(bytes) {
  const tables = readSfntTables(bytes);
  const count = readGlyphCount(tables);
  if (!count) {
    return null;
  }
  // An original encoding must come from disjoint sfnt table ranges.
  const nonempty = [...tables.values()].filter(table => table.byteLength);
  nonempty.sort((a, b) => a.byteOffset - b.byteOffset);
  let end = bytes.byteOffset + 12 + tables.size * 16;
  for (const table of nonempty) {
    if (table.byteOffset < end) {
      return null;
    }
    end = table.byteOffset + table.byteLength;
  }
  return { tables, count };
}

function readPdfASymbolicTrueType(bytes) {
  const source = readOriginalTrueType(bytes);
  const cmap = source?.tables.get("cmap");
  const directory = readCmapDirectory(cmap);
  if (!directory) {
    return null;
  }
  const { directoryEnd, mac, symbol } = directory;
  const usesMac = symbol === undefined;
  const offset = usesMac ? mac : symbol;
  if (!Number.isInteger(offset) || offset < directoryEnd) {
    return null;
  }
  const lookup = readCmapSubtable(cmap, offset, usesMac ? "mac" : "symbol");
  if (!lookup) {
    return null;
  }
  return {
    // GID 0 confirms an unmapped code. An index beyond the original glyph
    // count is malformed, and these glyph indexes provide no Unicode value.
    glyphIndex(code) {
      if (!Number.isInteger(code) || code < 0 || code > 255) {
        return null;
      }
      const gid = lookup(code);
      return gid < source.count ? gid : null;
    },
  };
}

// A string proves a Unicode mapping, undefined is a verified absence, and
// null indicates unsupported or unverified input. Only original, embedded
// non-symbolic TrueType programs are passed to this reader.
function readPdfATrueTypeUnicode(
  bytes,
  getName,
  { nativeEncoding = false } = {}
) {
  const source = readOriginalTrueType(bytes);
  if (!source) {
    return null;
  }
  const { tables, count } = source;
  const cmap = readCmap(tables.get("cmap"), nativeEncoding);
  if (cmap === null || (nativeEncoding && !cmap)) {
    return null;
  }
  let postGlyphs;
  const glyphsUnicode = getGlyphsUnicode();
  return code => {
    if (nativeEncoding) {
      const gid = cmap.lookup(code);
      if (gid >= count) {
        return null;
      }
      return gid && isAdobeGlyphName(macGlyphNames[code])
        ? macintosh.decode(Uint8Array.of(code))
        : undefined;
    }
    const name = getName(code) || StandardEncoding[code];
    if (!name || name === ".notdef" || !isAdobeGlyphName(name)) {
      return undefined;
    }
    const unicode = glyphsUnicode[name];
    if (unicode === undefined) {
      // The glyph list name stands for a sequence, not a scalar cmap key.
      return null;
    }
    const charCode = cmap?.usesMac ? macGlyphNames.indexOf(name) : unicode;
    const gid = charCode >= 0 ? cmap?.lookup(charCode) : 0;
    if (gid >= count) {
      return null;
    }
    if (gid) {
      return String.fromCodePoint(unicode);
    }
    if (postGlyphs === undefined) {
      postGlyphs = readPostGlyphs(tables.get("post"), count);
    }
    const postGid = postGlyphs?.get(name);
    if (postGlyphs === null || postGid === null) {
      return null;
    }
    return postGid ? String.fromCodePoint(unicode) : undefined;
  };
}

export {
  readPdfASymbolicTrueType,
  readPdfATrueTypeUnicode,
  sfntSignature,
  trueTypeGlyphCount,
};
