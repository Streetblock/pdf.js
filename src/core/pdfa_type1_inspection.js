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
  ExpertCharset,
  ExpertSubsetCharset,
  ISOAdobeCharset,
} from "./charsets.js";
import { ExpertEncoding, StandardEncoding } from "./encodings.js";
import { bytesToString } from "../shared/util.js";
import { CFFStandardStrings } from "./cff_parser.js";

const GLYPH_NAME = /^[\w.-]{1,127}$/;
const PS_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?$/i;
const PS_SPACE = /[\0\t\n\f\r ]/;
const PS_ENCODING_WORDS = new Set([
  "/StandardEncoding",
  "/array",
  "/begin",
  "/bind",
  "/currentdict",
  "/currentfile",
  "/def",
  "/dict",
  "/dup",
  "/eexec",
  "/end",
  "/exch",
  "/for",
  "/index",
  "/noaccess",
  "/put",
  "/readonly",
]);
const MAX_TYPE1_HEADER = 128 * 1024;

function tokenizeType1Header(header) {
  const tokens = [];
  const lexer =
    /[\0\t\n\f\r ]+|%[^\r\n]*|[[\]{}]|[^\0\t\n\f\r ()%[\]{}<>/]+|\/[^\0\t\n\f\r ()%[\]{}<>/]+/gy;
  while (lexer.lastIndex < header.length) {
    let start = lexer.lastIndex;
    if (header[start] === "(") {
      let depth = 1;
      while (++start < header.length && depth) {
        if (header[start] === "\\") {
          start++;
        } else if (header[start] === "(") {
          depth++;
        } else if (header[start] === ")") {
          depth--;
        }
      }
      if (depth) {
        return null;
      }
      tokens.push("(string)");
      lexer.lastIndex = start;
      continue;
    }
    const token = lexer.exec(header)?.[0];
    if (!token) {
      return null;
    }
    if (!PS_SPACE.test(token[0]) && token[0] !== "%") {
      tokens.push(token);
    }
  }
  return tokens;
}

// Match the Type 1 encoding declarations inside the original Length1 bytes.
// The encrypted glyph programs are outside this encoding inspection.
function readType1Encoding(bytes, length1) {
  if (
    !Number.isInteger(length1) ||
    length1 <= 0 ||
    length1 > MAX_TYPE1_HEADER ||
    length1 + 4 >= bytes.length
  ) {
    return null;
  }
  const header = bytesToString(bytes.subarray(0, length1));
  if (
    !/^%!(?:PS-AdobeFont|FontType1)-1\.\d+:[^\r\n]*(?:\r|\n)/.test(header) ||
    !/[\0\t\n\f\r ]eexec[\0\t\n\f\r ]+$/.test(header)
  ) {
    return null;
  }
  const tokens = tokenizeType1Header(header);
  if (!tokens) {
    return null;
  }
  let at = 0;
  function take(...expected) {
    if (!expected.every((token, i) => tokens[at + i] === token)) {
      return false;
    }
    at += expected.length;
    return true;
  }
  function isLiteral(token) {
    return (
      token === "(string)" ||
      token === "true" ||
      token === "false" ||
      PS_NUMBER.test(token) ||
      token?.startsWith("/")
    );
  }
  function literalValue(depth) {
    const token = tokens[at++];
    if (depth > 4) {
      return false;
    }
    if (token === "[" || token === "{") {
      while (isLiteral(tokens[at])) {
        at++;
      }
      return take(token === "[" ? "]" : "}");
    }
    if (/^\d+$/.test(token) && take("dict", "dup", "begin")) {
      while (tokens[at]?.startsWith("/")) {
        const key = tokens[at++];
        if (
          PS_ENCODING_WORDS.has(key) ||
          !literalValue(depth + 1) ||
          !takeDef()
        ) {
          return false;
        }
      }
      return take("end");
    }
    return isLiteral(token);
  }
  function takeDef() {
    if (tokens[at] === "readonly" || tokens[at] === "noaccess") {
      at++;
    }
    return take("def");
  }
  if (!/^\d+$/.test(tokens[at++]) || !take("dict")) {
    return null;
  }
  const duplicated = take("dup");
  if (!take("begin")) {
    return null;
  }
  let fontType = null;
  let names = null;
  const keys = new Set();
  while (tokens[at]?.startsWith("/")) {
    const key = tokens[at++];
    if (keys.has(key) || PS_ENCODING_WORDS.has(key)) {
      return null;
    }
    keys.add(key);
    if (key === "/Encoding") {
      if (take("StandardEncoding")) {
        names = StandardEncoding.map(name => name || ".notdef");
      } else if (take("256", "array")) {
        names = new Array(256);
        if (
          take(
            "0",
            "1",
            "255",
            "{",
            "1",
            "index",
            "exch",
            "/.notdef",
            "put",
            "}"
          )
        ) {
          take("bind");
          if (!take("for")) {
            return null;
          }
          names.fill(".notdef");
        }
        while (take("dup")) {
          const index = tokens[at++];
          const name = tokens[at++];
          if (
            !/^\d{1,3}$/.test(index) ||
            +index > 255 ||
            name?.[0] !== "/" ||
            !GLYPH_NAME.test(name.slice(1)) ||
            !take("put")
          ) {
            return null;
          }
          names[+index] = name.slice(1);
        }
      } else {
        return null;
      }
    } else {
      if (key === "/FontType") {
        fontType = tokens[at];
      }
      if (!literalValue(0)) {
        return null;
      }
    }
    if (!takeDef()) {
      return null;
    }
  }
  return fontType === "1" &&
    (take("currentdict") || duplicated) &&
    take("end", "currentfile", "eexec") &&
    at === tokens.length
    ? names
    : null;
}

function readCffIndex(bytes, view, offset) {
  const count = view.getUint16(offset);
  if (!count) {
    return { count, end: offset + 2 };
  }
  const width = bytes[offset + 2];
  const data = offset + 3 + (count + 1) * width;
  if (!(width >= 1 && width <= 4 && data <= bytes.length)) {
    return null;
  }
  const offsets = new Uint32Array(count + 1);
  let at = offset + 3;
  let nonEmpty = true;
  for (let i = 0; i <= count; i++) {
    let value = 0;
    for (let j = 0; j < width; j++) {
      value = value * 256 + bytes[at++];
    }
    if (!i ? value !== 1 : value < offsets[i - 1]) {
      return null;
    }
    if (i && value === offsets[i - 1]) {
      nonEmpty = false;
    }
    offsets[i] = value;
  }
  const end = data + offsets[count] - 1;
  return end <= bytes.length
    ? {
        count,
        end,
        nonEmpty,
        get: index =>
          bytes.subarray(
            data + offsets[index] - 1,
            data + offsets[index + 1] - 1
          ),
      }
    : null;
}

function readCffTopDict(dict) {
  const operators = new Map();
  const view = new DataView(dict.buffer, dict.byteOffset, dict.length);
  let operands = [];
  let at = 0;
  while (at < dict.length) {
    let value = dict[at++];
    if (value <= 21) {
      if (value === 12) {
        if (at === dict.length) {
          return null;
        }
        value = 0x0c00 + dict[at++];
      }
      if (operators.has(value)) {
        return null;
      }
      operators.set(value, operands);
      operands = [];
      continue;
    }
    if (value === 28) {
      value = view.getInt16(at);
      at += 2;
    } else if (value === 29) {
      value = view.getInt32(at);
      at += 4;
    } else if (value === 30) {
      let terminated = false;
      while (at < dict.length && !terminated) {
        const nibbles = dict[at++];
        const high = nibbles >> 4;
        const low = nibbles & 15;
        if (high === 13 || (high !== 15 && low === 13)) {
          return null;
        }
        terminated = high === 15 || low === 15;
      }
      if (!terminated) {
        return null;
      }
      value = NaN; // A real operand cannot be a byte offset or a count.
    } else if (value >= 32 && value <= 246) {
      value -= 139;
    } else if (value >= 247 && value <= 254 && at < dict.length) {
      value =
        value < 251
          ? (value - 247) * 256 + dict[at++] + 108
          : -(value - 251) * 256 - dict[at++] - 108;
    } else {
      return null;
    }
    if (operands.length >= 48) {
      return null;
    }
    operands.push(value);
  }
  return operands.length ? null : operators;
}

function readCffCharset(bytes, view, offset, count, stringIndex) {
  if (offset <= 2) {
    const charset = [ISOAdobeCharset, ExpertCharset, ExpertSubsetCharset][
      offset
    ];
    return count <= charset.length ? { glyphs: charset.slice(0, count) } : null;
  }
  const glyphs = [".notdef"];
  const names = new Set(glyphs);
  let at = offset;
  const format = bytes[at++];
  if (format !== 0 && format !== 1 && format !== 2) {
    return null;
  }
  while (glyphs.length < count) {
    const first = view.getUint16(at);
    at += 2;
    let extra = 0;
    if (format === 1) {
      extra = view.getUint8(at++);
    } else if (format === 2) {
      extra = view.getUint16(at);
      at += 2;
    }
    if (glyphs.length + extra >= count || first + extra > 0xffff) {
      return null;
    }
    for (let sid = first; sid <= first + extra; sid++) {
      const name = cffGlyphName(sid, stringIndex);
      if (!name || names.has(name)) {
        return null;
      }
      glyphs.push(name);
      names.add(name);
    }
  }
  return { glyphs, end: at };
}

function cffGlyphName(sid, stringIndex) {
  if (sid < CFFStandardStrings.length) {
    return CFFStandardStrings[sid];
  }
  const custom = sid - CFFStandardStrings.length;
  if (custom >= stringIndex.count) {
    return null;
  }
  const bytes = stringIndex.get(custom);
  const name = bytes.length <= 127 && bytesToString(bytes);
  return name && GLYPH_NAME.test(name) ? name : null;
}

function readCffEncoding(bytes, view, offset, glyphs, stringIndex) {
  const names = new Array(256).fill(".notdef");
  const glyphNames = new Set(glyphs);
  if (offset <= 1) {
    const predefined = offset ? ExpertEncoding : StandardEncoding;
    for (let code = 0; code < names.length; code++) {
      const name = predefined[code];
      if (glyphNames.has(name)) {
        names[code] = name;
      }
    }
    return { names };
  }
  let at = offset;
  const format = view.getUint8(at++);
  const encoding = format & 0x7f;
  if (encoding !== 0 && encoding !== 1) {
    return null;
  }
  const count = view.getUint8(at++);
  let gid = 1;
  for (let i = 0; i < count; i++) {
    const first = view.getUint8(at++);
    const last = first + (encoding === 1 ? view.getUint8(at++) : 0);
    if (last >= 256 || gid + last - first >= glyphs.length) {
      return null;
    }
    for (let code = first; code <= last; code++) {
      if (names[code] !== ".notdef") {
        return null;
      }
      names[code] = glyphs[gid++];
    }
  }
  if (format & 0x80) {
    const supplements = view.getUint8(at++);
    for (let i = 0; i < supplements; i++) {
      const code = view.getUint8(at++);
      const name = cffGlyphName(view.getUint16(at), stringIndex);
      at += 2;
      if (
        !glyphNames.has(name) ||
        name === ".notdef" ||
        names[code] !== ".notdef"
      ) {
        return null;
      }
      names[code] = name;
    }
  }
  return { names, end: at };
}

function readType1CEncoding(bytes) {
  const headerSize = bytes[2];
  if (
    bytes[0] !== 1 ||
    bytes[1] !== 0 ||
    !(headerSize >= 4 && headerSize < bytes.length) ||
    !(bytes[3] >= 1 && bytes[3] <= 4)
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const nameIndex = readCffIndex(bytes, view, headerSize);
  if (nameIndex?.count !== 1 || !nameIndex.nonEmpty) {
    return null;
  }
  const dictIndex = readCffIndex(bytes, view, nameIndex.end);
  if (dictIndex?.count !== 1 || !dictIndex.nonEmpty) {
    return null;
  }
  const stringIndex = readCffIndex(bytes, view, dictIndex.end);
  const subrIndex = stringIndex && readCffIndex(bytes, view, stringIndex.end);
  const dict = readCffTopDict(dictIndex.get(0));
  if (
    !subrIndex ||
    !dict ||
    dict.has(0x0c1e) ||
    dict.has(0x0c14) ||
    dict.has(0x0c15)
  ) {
    // CID-keyed fonts, synthetic sources and executable PostScript metadata
    // cannot supply a native Type 1 encoding through this path.
    return null;
  }
  function offset(op, builtin, fallback) {
    const operands = dict.get(op);
    if (!operands) {
      return fallback;
    }
    const [value] = operands;
    return operands.length === 1 &&
      Number.isInteger(value) &&
      ((value >= 0 && value <= builtin) ||
        (value >= subrIndex.end && value < bytes.length))
      ? value
      : null;
  }
  const charsetOffset = offset(15, 2, 0);
  const encodingOffset = offset(16, 1, 0);
  const charStringsOffset = offset(17, -1, null);
  if (
    charsetOffset === null ||
    encodingOffset === null ||
    charStringsOffset === null
  ) {
    return null;
  }
  const charStrings = readCffIndex(bytes, view, charStringsOffset);
  if (!charStrings?.nonEmpty) {
    return null;
  }
  const charset = readCffCharset(
    bytes,
    view,
    charsetOffset,
    charStrings.count,
    stringIndex
  );
  const encoding =
    charset &&
    readCffEncoding(bytes, view, encodingOffset, charset.glyphs, stringIndex);
  if (!encoding) {
    return null;
  }
  const ranges = [[charStringsOffset, charStrings.end]];
  if (charset.end !== undefined) {
    ranges.push([charsetOffset, charset.end]);
  }
  if (encoding.end !== undefined) {
    ranges.push([encodingOffset, encoding.end]);
  }
  const privateDict = dict.get(18);
  if (privateDict) {
    const [size, start] = privateDict;
    if (
      privateDict.length !== 2 ||
      !Number.isInteger(size) ||
      size < 0 ||
      !Number.isInteger(start) ||
      start < subrIndex.end ||
      start + size > bytes.length
    ) {
      return null;
    }
    if (size) {
      ranges.push([start, start + size]);
    }
  }
  ranges.sort((first, second) => first[0] - second[0]);
  return ranges.some(([start], i) => i > 0 && start < ranges[i - 1][1])
    ? null
    : encoding.names;
}

function openTypeCff(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (view.getUint32(0) !== 0x4f54544f) {
    return null;
  }
  const count = view.getUint16(4);
  const directoryEnd = 12 + count * 16;
  if (!count || count > 256 || directoryEnd > bytes.length) {
    return null;
  }
  const tables = new Map();
  const ranges = [];
  for (let record = 12; record < directoryEnd; record += 16) {
    const tag = view.getUint32(record);
    const start = view.getUint32(record + 8);
    const size = view.getUint32(record + 12);
    if (
      tables.has(tag) ||
      start < directoryEnd ||
      start % 4 ||
      start + size > bytes.length
    ) {
      return null;
    }
    const end = start + size;
    tables.set(tag, { start, end });
    if (size) {
      ranges.push({ start, end });
    }
  }
  ranges.sort((first, second) => first.start - second.start);
  if (ranges.some(({ start }, i) => i > 0 && start < ranges[i - 1].end)) {
    return null;
  }
  const cff = tables.get(0x43464620); // CFF
  const cmap = tables.get(0x636d6170);
  if (
    !cff ||
    !cmap ||
    cmap.end - cmap.start < 4 ||
    view.getUint16(cmap.start) !== 0
  ) {
    return null;
  }
  const cmapRecords = view.getUint16(cmap.start + 2);
  return cmapRecords > 0 && 4 + cmapRecords * 8 <= cmap.end - cmap.start
    ? bytes.subarray(cff.start, cff.end)
    : null;
}

function readPdfAType1Encoding(bytes, format, length1) {
  try {
    if (format === "Type1") {
      return readType1Encoding(bytes, length1);
    }
    if (format === "Type1C") {
      return readType1CEncoding(bytes);
    }
    if (format === "OpenType") {
      const cff = openTypeCff(bytes);
      return cff && readType1CEncoding(cff);
    }
    return null;
  } catch (error) {
    // DataView rejects truncated byte ranges. Leave the encoding open.
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

export { readPdfAType1Encoding };
