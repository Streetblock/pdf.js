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

import { Cmd, EOF, isName, Name, Ref } from "./primitives.js";
import { isDelimiter, skipWhite } from "./pdfa_raw_syntax.js";
import { Parser } from "./parser.js";
import { PdfAScalarLexer } from "./pdfa_scalar_inspection.js";
import { Stream } from "./stream.js";

const INLINE_IMAGE_FILTER_RULE = "6.1.10-1";
const MAX_FILTERS = 256;
const MAX_TOKENS = 200_000;
const AMBIGUOUS = Symbol("ambiguous");
const UNEXPECTED_CONTENT_TOKENS = new Set([
  "ID",
  "EI",
  "]",
  ">",
  ">>",
  "{",
  "}",
]);

// ISO 32000-1 8.9.7 and Tables 93–94, with PDF/A's restrictions on LZW and
// Crypt. JBIG2Decode and JPXDecode are only available for external images.
const FILTERS = new Set([
  "AHx",
  "ASCIIHexDecode",
  "A85",
  "ASCII85Decode",
  "Fl",
  "FlateDecode",
  "RL",
  "RunLengthDecode",
  "CCF",
  "CCITTFaxDecode",
  "DCT",
  "DCTDecode",
]);

function finding(status, detail) {
  return { id: INLINE_IMAGE_FILTER_RULE, status, detail };
}

function inspectInlineImageDictionary(dict) {
  let open;
  for (const key of ["F", "Filter"]) {
    const raw = dict.getRaw(key);
    if (raw === undefined || raw === null) {
      continue;
    }
    const filters = Array.isArray(raw) ? raw : [raw];
    for (let i = 0; i < Math.min(filters.length, MAX_FILTERS); i++) {
      const filter = filters[i];
      if (filter instanceof Ref) {
        open ??= finding(
          "unknown",
          `Inline image /${key} contains an indirect reference.`
        );
      } else if (!(filter instanceof Name)) {
        return finding(
          "fail",
          `Inline image /${key} filter ${i + 1} must be a PDF name.`
        );
      } else if (!FILTERS.has(filter.name)) {
        return finding(
          "fail",
          `Inline image filter /${filter.name.slice(0, 127)} is not permitted in PDF/A-3.`
        );
      }
    }
    if (filters.length > MAX_FILTERS) {
      open ??= finding(
        "unknown",
        "The inline image filter inspection limit was exceeded."
      );
    }
  }
  return open ?? finding("pass", "Inline image filters checked.");
}

function whiteSpace(byte) {
  return (
    byte === 0 ||
    byte === 9 ||
    byte === 10 ||
    byte === 12 ||
    byte === 13 ||
    byte === 32
  );
}

function inlineValue(dict, short, full) {
  const left = dict.getRaw(short),
    right = dict.getRaw(full);
  return left !== undefined &&
    left !== null &&
    right !== undefined &&
    right !== null &&
    left !== right
    ? AMBIGUOUS
    : (left ?? right);
}

function inlineImageBytes(dict) {
  const width = inlineValue(dict, "W", "Width");
  const height = inlineValue(dict, "H", "Height");
  if (
    !Number.isSafeInteger(width) ||
    width <= 0 ||
    !Number.isSafeInteger(height) ||
    height <= 0
  ) {
    return null;
  }
  const mask = inlineValue(dict, "IM", "ImageMask");
  const bits = inlineValue(dict, "BPC", "BitsPerComponent");
  let components, depth;
  if (mask === true) {
    if (bits !== undefined && bits !== null && bits !== 1) {
      return null;
    }
    components = depth = 1;
  } else {
    if (
      (mask !== undefined && mask !== null && mask !== false) ||
      ![1, 2, 4, 8, 16].includes(bits)
    ) {
      return null;
    }
    depth = bits;
    const color = inlineValue(dict, "CS", "ColorSpace");
    if (
      isName(color, "G") ||
      isName(color, "DeviceGray") ||
      (Array.isArray(color) &&
        color.length === 4 &&
        (isName(color[0], "I") || isName(color[0], "Indexed")))
    ) {
      components = 1;
    } else if (isName(color, "RGB") || isName(color, "DeviceRGB")) {
      components = 3;
    } else if (isName(color, "CMYK") || isName(color, "DeviceCMYK")) {
      components = 4;
    } else {
      return null;
    }
  }
  const row = width * depth * components;
  const length = Math.ceil(row / 8) * height;
  return Number.isSafeInteger(row) && Number.isSafeInteger(length)
    ? length
    : null;
}

function asciiHexEnd(bytes, offset) {
  for (; offset < bytes.length; offset++) {
    const byte = bytes[offset];
    if (byte === 0x3e) {
      return offset + 1;
    }
    if (
      !whiteSpace(byte) &&
      !(byte >= 0x30 && byte <= 0x39) &&
      !(byte >= 0x41 && byte <= 0x46) &&
      !(byte >= 0x61 && byte <= 0x66)
    ) {
      break;
    }
  }
  return null;
}

function ascii85End(bytes, offset) {
  let group = 0;
  for (; offset < bytes.length; offset++) {
    const byte = bytes[offset];
    if (byte === 0x7e) {
      return bytes[offset + 1] === 0x3e && group !== 1 ? offset + 2 : null;
    }
    if (whiteSpace(byte) || (byte === 0x7a && group === 0)) {
      continue;
    }
    if (byte < 0x21 || byte > 0x75) {
      break;
    }
    group = (group + 1) % 5;
  }
  return null;
}

function runLengthEnd(bytes, offset) {
  while (offset < bytes.length) {
    const code = bytes[offset++];
    if (code === 128) {
      return offset;
    }
    offset += code < 128 ? code + 1 : 1;
  }
  return null;
}

function jpegEnd(bytes, offset) {
  if (bytes[offset++] !== 0xff || bytes[offset++] !== 0xd8) {
    return null;
  }
  let inScan = false,
    sawScan = false;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) {
      if (inScan) {
        continue;
      }
      break;
    }
    while (bytes[offset] === 0xff) {
      offset++;
    }
    const marker = bytes[offset++];
    if (inScan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) {
      continue;
    }
    if (marker === 0xd9) {
      return sawScan ? offset : null;
    }
    if (
      marker === undefined ||
      marker < 0xc0 ||
      (marker >= 0xd0 && marker <= 0xd8)
    ) {
      break;
    }
    if (offset + 2 > bytes.length) {
      break;
    }
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) {
      break;
    }
    offset += length;
    inScan = marker === 0xda || (marker === 0xdc && inScan);
    sawScan ||= marker === 0xda;
  }
  return null;
}

function imageDataEnd(dict, bytes, start) {
  const value = inlineValue(dict, "F", "Filter");
  const first = Array.isArray(value) ? value[0] : value;
  const name = first instanceof Name ? first.name : null;
  if (!whiteSpace(bytes[start - 1])) {
    // The ASCII filters may start immediately after ID. The lexer has
    // consumed their first data byte as its look-ahead in that case.
    if (!["AHx", "ASCIIHexDecode", "A85", "ASCII85Decode"].includes(name)) {
      return null;
    }
    start--;
  }
  switch (name) {
    case "AHx":
    case "ASCIIHexDecode":
      return asciiHexEnd(bytes, start);
    case "A85":
    case "ASCII85Decode":
      return ascii85End(bytes, start);
    case "RL":
    case "RunLengthDecode":
      return runLengthEnd(bytes, start);
    case "DCT":
    case "DCTDecode":
      return jpegEnd(bytes, start);
    default:
      if (
        value === undefined ||
        value === null ||
        (Array.isArray(value) && !value.length)
      ) {
        const length = inlineImageBytes(dict);
        return length === null ? null : start + length;
      }
      return null;
  }
}

function endInlineImage(dict, bytes, start) {
  let end = imageDataEnd(dict, bytes, start);
  if (end === null || end > bytes.length) {
    return null;
  }
  while (whiteSpace(bytes[end])) {
    end++;
  }
  if (bytes[end] !== 0x45 || bytes[end + 1] !== 0x49) {
    return null;
  }
  end += 2;
  const next = bytes[end];
  return end === bytes.length ||
    whiteSpace(next) ||
    "()<>[]{}/%".includes(String.fromCharCode(next))
    ? end
    : null;
}

class PdfAContentLexer extends PdfAScalarLexer {
  getObj() {
    const { bytes, end } = this.stream;
    this.previousTokenStart = this.lastTokenStart;
    this.previousTokenEnd = this.tokenEnd;
    this.lastTokenStart = skipWhite(bytes, this.tokenEnd, end);
    return super.getObj();
  }
}

function inspectPdfAInlineImageFilters(
  bytes,
  remainingTokens = MAX_TOKENS,
  { onHexString, onScalarFinding, onOperator, onInlineImage, boundaries } = {}
) {
  let tokens = 0,
    images = 0,
    atImage = false,
    complete = true,
    open,
    failure;
  const operands = [];
  let boundary = 0,
    splitOperand = false;
  try {
    // The renderer's command map can split a single token such as qQ
    // into multiple known operators. Validation uses original token boundaries.
    const lexer = new PdfAContentLexer(
      new Stream(bytes),
      null,
      onHexString,
      onScalarFinding
    );
    const parser = new Parser({
      lexer,
      xref: null,
      inlineImageObserver(dict, { offset, start }) {
        if (!atImage) {
          return null;
        }
        images++;
        onInlineImage?.(dict, offset);
        const result = { ...inspectInlineImageDictionary(dict), offset };
        if (result.status === "fail") {
          failure ??= result;
        } else if (result.status === "unknown") {
          open ??= result;
        }
        const end = endInlineImage(dict, bytes, start);
        if (end === null) {
          open ??= {
            ...finding(
              "unknown",
              "The inline image data boundary could not be established."
            ),
            offset,
          };
        }
        return end;
      },
    });
    while (parser.buf1 !== EOF) {
      if (tokens >= remainingTokens) {
        complete = false;
        open ??= finding(
          "unknown",
          "The content token inspection limit was exceeded."
        );
        break;
      }
      tokens++;
      const operator = parser.buf1 instanceof Cmd ? parser.buf1.cmd : null;
      // ISO 32000-1, Table 30: a /Contents array can be divided between
      // tokens. Keep the original boundaries when identifying AF operands.
      while (boundaries && boundaries[boundary] <= lexer.previousTokenStart) {
        boundary++;
      }
      const split =
        !!boundaries && boundaries[boundary] < lexer.previousTokenEnd;
      atImage = operator === "BI";
      if (atImage && operands.length) {
        throw new Error("An inline image cannot have content operands.");
      }
      if (UNEXPECTED_CONTENT_TOKENS.has(operator)) {
        throw new Error("A content token is out of context.");
      }
      if (operator !== null && operator !== "[" && operator !== "<<") {
        // Parser.buf1 is the older of the lexer's two lookahead tokens.
        const offset = lexer.previousTokenStart;
        if (offset > 0 && !isDelimiter(bytes[offset - 1])) {
          throw new Error("A content operator has no leading token boundary.");
        }
        onOperator?.(operator, offset, operands, split || splitOperand);
      }
      const token = parser.getObj();
      if (token instanceof Ref) {
        throw new Error("A content operand is an indirect reference.");
      }
      if (atImage || token instanceof Cmd) {
        operands.length = 0;
        splitOperand = false;
      } else {
        splitOperand ||= split;
        operands.push(token);
      }
    }
    if (operands.length) {
      complete = false;
      open ??= finding(
        "unknown",
        "The content stream has incomplete operands."
      );
    }
  } catch {
    complete = false;
    open ??= finding(
      "unknown",
      "The content stream could not be fully parsed."
    );
  }
  return {
    finding:
      failure ??
      open ??
      (images
        ? finding("pass", "Inline image filters checked.")
        : finding(
            "not-applicable",
            "No inline image found in the content stream."
          )),
    tokens,
    images,
    complete,
  };
}

export { INLINE_IMAGE_FILTER_RULE, inspectPdfAInlineImageFilters };
