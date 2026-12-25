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
import { EOF, isCmd, Name, Ref } from "./primitives.js";
import { Lexer, Parser } from "./parser.js";
import { MissingDataException } from "./core_utils.js";
import { skipWhite } from "./pdfa_raw_syntax.js";
import { Stream } from "./stream.js";

const MAX_OBJECT_BYTES = 256 * 1024;
const MAX_SECTION_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_PAIRS = 128;

function unknown() {
  return {
    status: "unknown",
    detail:
      "The original signature span or revision boundary could not be established within the inspection limits.",
  };
}

function fail(detail) {
  return { status: "fail", detail };
}

// Parser buffers two tokens. Keep the original bounds of buf1, even for
// escaped names, literal strings, comments and whitespace inside hex strings.
class SignatureLexer extends Lexer {
  count = 0;

  depth = 0;

  getObj() {
    this.previous = this.token;
    if (this.finished) {
      return EOF;
    }
    const { stream } = this;
    const start = skipWhite(
      stream.bytes,
      stream.pos - Number(this.currentChar >= 0),
      stream.end
    );
    const obj = super.getObj();
    const end = stream.pos - Number(this.currentChar >= 0);
    this.token = { start, end };
    if (isCmd(obj, "<<") || isCmd(obj, "[")) {
      this.depth++;
    } else if (isCmd(obj, ">>") || isCmd(obj, "]")) {
      this.depth--;
    }
    if (
      ++this.count > 16384 ||
      this.depth > 48 ||
      this.depth < 0 ||
      isCmd(obj, "BI") ||
      isCmd(obj, "ID") ||
      isCmd(obj, "stream")
    ) {
      throw new FormatError("Unsupported signature object syntax.");
    }
    this.finished = isCmd(obj, "endobj");
    return obj;
  }
}

// Only examine the signature dictionary itself. A text search would also
// accept /Contents decoys in nested dictionaries, comments or other strings.
function readDictionary(parser, range, contents, field) {
  if (!isCmd(parser.buf1, "<<")) {
    return null;
  }
  parser.shift();
  const { lexer } = parser;
  let span = null;
  let integers = false;
  const keys = new Set();
  while (!isCmd(parser.buf1, ">>")) {
    const key = parser.getObj();
    if (!(key instanceof Name) || keys.has(key.name)) {
      return null;
    }
    keys.add(key.name);
    if (field && key.name === "V") {
      span = readDictionary(parser, range, contents, false);
    } else if (!field && key.name === "Contents") {
      if (parser.buf1 !== contents) {
        return null;
      }
      span = lexer.previous;
      parser.shift();
    } else if (!field && key.name === "ByteRange" && range) {
      if (!isCmd(parser.buf1, "[")) {
        return null;
      }
      parser.shift();
      integers = true;
      for (const n of range) {
        if (parser.buf1 !== n) {
          return null;
        }
        // The normal PDF.js lexer also converts real 0.0 and repaired
        // numeric tokens to JS integers. Table 252 requires integer tokens.
        const { start, end } = lexer.previous;
        integers &&= /^[+-]?\d+$/.test(
          bytesToString(lexer.stream.bytes.subarray(start, end))
        );
        parser.shift();
      }
      if (!isCmd(parser.buf1, "]")) {
        return null;
      }
      parser.shift();
    } else {
      parser.getObj();
    }
  }
  parser.shift();
  if (field || !span) {
    return span;
  }
  return { ...span, integers };
}

function contentsSpan(xref, raw, owner, range, contents, budget) {
  const field = !(raw instanceof Ref);
  const ref = field ? Ref.fromString(owner?.objId) : raw;
  const entry = ref && xref.getEntry(ref.num);
  if (!entry?.uncompressed || entry.gen !== ref.gen) {
    return null;
  }
  const offset = xref.stream.start + entry.offset;
  const length = Math.min(MAX_OBJECT_BYTES, xref.stream.end - offset);
  if (length <= 0 || (budget.remaining -= length) < 0) {
    return null;
  }
  const bytes = xref.stream.getByteRange(offset, offset + length);
  const lexer = new SignatureLexer(new Stream(bytes));
  const parser = new Parser({ lexer, xref: null });
  if (
    lexer.previous.start !== 0 ||
    parser.getObj() !== ref.num ||
    parser.getObj() !== ref.gen ||
    !isCmd(parser.getObj(), "obj")
  ) {
    return null;
  }
  const numbers =
    Array.isArray(range) &&
    range.length <= MAX_PAIRS * 2 &&
    range.every(Number.isFinite);
  const span = readDictionary(parser, numbers ? range : null, contents, field);
  if (!span || !isCmd(parser.buf1, "endobj") || lexer.previous.end === length) {
    return null;
  }
  return {
    start: offset + span.start,
    end: offset + span.end,
    integers: span.integers,
    hexString: bytes[span.start] === 60,
    // PDF.js can skip non-hex characters in recovery. A delimited span
    // remains measurable, but its decoded payload is not reliable.
    contentsUnverified:
      bytes[span.start] === 60
        ? !/^<[\da-f\0\t\n\f\r ]*>$/i.test(
            bytesToString(bytes.subarray(span.start, span.end))
          )
        : bytes[span.start] !== 40 ||
          bytes[span.end - 1] !== 41 ||
          /[\u0100-\uffff]/.test(contents),
  };
}

// An earlier signature covers its own revision, not later incremental
// updates. Confirm the footer against the primary sections actually read
// from the active xref chain. Merely ending on a string "%%EOF" is not proof.
function coversRevision(xref, end, budget) {
  const { stream } = xref;
  if (end === stream.end) {
    return true;
  }
  const later = xref.countUpdatesAfter(end);
  if (later === null) {
    return null;
  }
  if (!later) {
    return false;
  }
  const start = Math.max(0, end - 16384);
  const tail = bytesToString(stream.getByteRange(start, end));
  const footer =
    /[\r\n]startxref[ \t]*(?:\r\n?|\n)[ \t]*(\d+)[ \t]*(?:\r\n?|\n)%%EOF[\0\t\n\f\r ]*$/.exec(
      tail
    );
  if (!footer) {
    return start && !tail.trim() ? null : false;
  }
  const pointer = Number(footer[1]);
  const footerOffset = start + footer.index;
  if (
    !Number.isSafeInteger(pointer) ||
    pointer < 1 ||
    pointer >= footerOffset ||
    xref.countUpdatesAfter(pointer) !== later + 1 ||
    xref.countUpdatesAfter(pointer + 1) !== later
  ) {
    return false;
  }
  // Reject ambiguous matches, e.g. a second copy of an earlier footer
  // inside data added in the next revision.
  const length = footerOffset - pointer;
  if (length > MAX_SECTION_BYTES || (budget.remaining -= length) < 0) {
    return null;
  }
  const section = bytesToString(stream.getByteRange(pointer, footerOffset));
  if (section.includes("%%EOF")) {
    return null;
  }
  return /(?:>>|endobj)[\0\t\n\f\r ]*$/.test(section) ? true : null;
}

// ISO 19005-3, 6.4.3 and ISO 32000-1, 12.8.1, Table 252. This check
// establishes byte coverage only, not the digest or the signer's identity.
function checkCoverage(xref, range, contents, span, budget) {
  if (range instanceof Ref || contents instanceof Ref) {
    return unknown();
  }
  if (
    !Array.isArray(range) ||
    range.length < 4 ||
    range.length % 2 ||
    typeof contents !== "string"
  ) {
    return fail(
      "The signature requires a ByteRange array of offset/length pairs and a Contents string."
    );
  }
  if (range.length > MAX_PAIRS * 2 || range.some(n => n instanceof Ref)) {
    return unknown();
  }
  let end = 0,
    gap = null;
  for (let i = 0; i < range.length; i += 2) {
    const offset = range[i],
      length = range[i + 1];
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < end ||
      length <= 0 ||
      offset > xref.stream.end - length ||
      (offset > end && (!i || gap))
    ) {
      return fail(
        "ByteRange must cover the revision from byte zero in order with only one gap."
      );
    }
    if (offset > end) {
      gap = { start: end, end: offset };
    }
    end = offset + length;
  }
  if (!gap) {
    return fail("ByteRange does not exclude the signature value.");
  }

  if (!span) {
    return unknown();
  }
  if (!span.integers || gap.start !== span.start || gap.end !== span.end) {
    return fail(
      "ByteRange must use integers and exclude exactly its own Contents string including the delimiters."
    );
  }
  const complete = coversRevision(xref, end, budget);
  if (complete === null) {
    return unknown();
  }
  if (!complete) {
    return fail(
      "ByteRange does not extend to the end of the signed PDF revision."
    );
  }
  return {
    status: "pass",
    detail: `ByteRange covers the revision ending at byte offset ${end}, excluding only Contents [${span.start}, ${span.end}).`,
  };
}

function checkSignatureRange(xref, signature, raw, budget, owner = null) {
  const range = signature.getRaw("ByteRange");
  const contents = signature.getRaw("Contents");
  budget.remaining ??= MAX_TOTAL_BYTES;
  try {
    const span =
      typeof contents === "string" &&
      contentsSpan(xref, raw, owner, range, contents, budget);
    const finding = checkCoverage(xref, range, contents, span, budget);
    if (span) {
      finding.hexString = span.hexString && !span.contentsUnverified;
    }
    if (
      contents instanceof Ref ||
      (typeof contents === "string" && (!span || span.contentsUnverified))
    ) {
      finding.contentsUnverified = true;
    }
    return finding;
  } catch (error) {
    if (error instanceof MissingDataException) {
      throw error;
    }
    return { ...unknown(), contentsUnverified: true };
  }
}

export { checkSignatureRange };
