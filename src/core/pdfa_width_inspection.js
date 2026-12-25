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

import { Cmd, Dict, isName } from "./primitives.js";
import { Lexer } from "./parser.js";
import { readTrueTypeWidths } from "../../packages/pdfa-validator/index.js";
import { Stream } from "./stream.js";

const GLYPH_WIDTH = "6.2.11.5-1";

// ISO 32000-1, Tables 111, 112 and 122. MissingWidth only applies outside
// a valid simple font interval. Never turn malformed entries into zero.
function simpleWidths(host, font) {
  const first = host.field(font, "FirstChar");
  const last = host.field(font, "LastChar");
  const widths = host.field(font, "Widths");
  if (
    !Number.isInteger(first) ||
    first < 0 ||
    !Number.isInteger(last) ||
    last > 255 ||
    first > last ||
    !Array.isArray(widths) ||
    widths.length !== last - first + 1
  ) {
    return null;
  }
  const fallback = () => {
    if (isName(host.field(font, "Subtype"), "Type3")) {
      return 0;
    }
    const descriptor = host.field(font, "FontDescriptor");
    return descriptor instanceof Dict
      ? (host.field(descriptor, "MissingWidth") ?? 0)
      : null;
  };
  return code =>
    code < first || code > last
      ? fallback()
      : host.resolve(widths[code - first]);
}

// Table 117: W can mix runs of explicit values and constant-width ranges.
// Keep intervals compact and charge the entries once per font. Ambiguous
// overlapping intervals must not be resolved by their order in the PDF.
function cidWidths(host, font) {
  const fallback = host.field(font, "DW") ?? 1000;
  const widths = host.field(font, "W") ?? [];
  if (!Array.isArray(widths) || widths.length > host.widthBudget) {
    return null;
  }
  host.widthBudget -= widths.length;
  const ranges = [];
  for (let i = 0; i < widths.length;) {
    const first = host.resolve(widths[i++]);
    const second = host.resolve(widths[i++]);
    if (!Number.isInteger(first) || first < 0 || first > 65535) {
      return null;
    }
    let last, value, list;
    if (Array.isArray(second)) {
      if (!second.length || second.length > host.widthBudget) {
        return null;
      }
      host.widthBudget -= second.length;
      last = first + second.length - 1;
      list = second;
    } else {
      last = second;
      if (i >= widths.length) {
        return null;
      }
      value = host.resolve(widths[i++]);
    }
    if (!Number.isInteger(last) || last < first || last > 65535) {
      return null;
    }
    ranges.push({ first, last, value, list });
  }
  ranges.sort((a, b) => a.first - b.first);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i - 1].last >= ranges[i].first) {
      return null;
    }
  }
  return cid => {
    let lo = 0,
      hi = ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const { first, last, value, list } = ranges[mid];
      if (cid < first) {
        hi = mid;
      } else if (cid > last) {
        lo = mid + 1;
      } else {
        return list ? host.resolve(list[cid - first]) : value;
      }
    }
    return fallback;
  };
}

// A Type 3 CharProc starts with d0 or d1. Both its wx operand and the PDF
// Widths array are in glyph space, independent of the chosen FontMatrix.
function type3Width(bytes) {
  if (!bytes?.length) {
    return null;
  }
  const lexer = new Lexer(new Stream(bytes));
  const wx = lexer.getObj();
  if (!Number.isFinite(wx) || lexer.getObj() !== 0) {
    return null;
  }
  let op = lexer.getObj();
  if (op instanceof Cmd && op.cmd === "d0") {
    return wx;
  }
  for (let i = 0; i < 4; i++) {
    if (!Number.isFinite(op)) {
      return null;
    }
    op = lexer.getObj();
  }
  return op instanceof Cmd && op.cmd === "d1" ? wx : null;
}

function checkGlyphWidth(host, info, path, code, gid, advance) {
  const cid = isName(info.type, "Type0");
  if (info.widths === undefined) {
    info.widths = cid
      ? cidWidths(host, info.target)
      : simpleWidths(host, info.target);
  }
  const width = info.widths?.(code);
  const program = info.program;
  if (program?.glyphCount) {
    if (program.widths === undefined) {
      program.widths = program.source
        ? readTrueTypeWidths(program.source.bytes)
        : null;
    }
    advance = program.widths?.(gid);
  }
  const label = (cid ? "CID " : "Code ") + code;
  if (!Number.isFinite(width) || !Number.isFinite(advance)) {
    host.unknown(
      path,
      label +
        ": the original dictionary width or glyph advance could not be established.",
      [GLYPH_WIDTH]
    );
    return;
  }
  const matches = Math.abs(width - advance) <= 1;
  host.note(
    GLYPH_WIDTH,
    matches ? "pass" : "fail",
    path,
    label +
      ": PDF width " +
      width +
      ", embedded advance " +
      advance +
      " (tolerance 1)."
  );
}

export { checkGlyphWidth, GLYPH_WIDTH, type3Width };
