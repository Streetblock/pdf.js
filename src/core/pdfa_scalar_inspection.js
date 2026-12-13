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

import { eolSize, isDelimiter } from "./pdfa_raw_syntax.js";
import { bytesToString } from "../shared/util.js";
import { Lexer } from "./parser.js";

const INTEGER = "6.1.13-1";
const REAL_MAX = "6.1.13-2";
const STRING = "6.1.13-3";
const NAME = "6.1.13-4";
const REAL_MIN = "6.1.13-5";
const NUMBER_RULES = [INTEGER, REAL_MAX, REAL_MIN];
const SCALAR_RULES = [INTEGER, REAL_MAX, STRING, NAME, REAL_MIN];
const NUMBER_TOKEN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const MAX_REAL = "3403" + "0".repeat(35);
const MIN_REAL_FRACTION = "0".repeat(37) + "1175";

function literalLength(bytes, start, end) {
  let length = 0;
  let depth = 1;
  for (let i = start + 1; i < end; i++) {
    const byte = bytes[i];
    if (byte === 0x5c) {
      const escaped = bytes[++i];
      if (i === end) {
        return null;
      }
      const continuation = eolSize(bytes, i);
      if (continuation) {
        i += continuation - 1;
        continue;
      }
      if (escaped >= 0x30 && escaped <= 0x37) {
        for (let extra = 0; extra < 2 && i + 1 < end; extra++) {
          if (bytes[i + 1] < 0x30 || bytes[i + 1] > 0x37) {
            break;
          }
          i++;
        }
      }
    } else if (byte === 0x28) {
      depth++;
    } else if (byte === 0x29 && --depth === 0) {
      return i + 1 === end ? length : null;
    } else if (byte === 13 && bytes[i + 1] === 10) {
      // ISO 32000-1 7.3.4.2 normalizes unescaped CRLF to one LF.
      i++;
    }
    length++;
  }
  return null;
}

function withinIntegerLimit(digits, limit) {
  return (
    digits.length < limit.length ||
    (digits.length === limit.length && digits <= limit)
  );
}

class PdfAScalarLexer extends Lexer {
  constructor(stream, knownCommands, onHexString, onScalarFinding) {
    super(
      stream,
      knownCommands,
      onHexString || onScalarFinding
        ? token => {
            onHexString?.(token);
            if (onScalarFinding) {
              this.noteLength(
                STRING,
                token.offset,
                token.complete && token.invalidOffset === null
                  ? Math.ceil(token.count / 2)
                  : null,
                32767,
                "Hexadecimal string"
              );
            }
          }
        : null
    );
    this.onScalarFinding = onScalarFinding;
  }

  get tokenEnd() {
    return this.stream.pos - Number(this.currentChar >= 0);
  }

  get scalarTokenDelimited() {
    const byte = this.stream.bytes[this.tokenEnd];
    return byte === undefined || isDelimiter(byte);
  }

  noteLength(id, start, length, limit, type) {
    if (length === null) {
      this.onScalarFinding(
        id,
        "unknown",
        start,
        `${type} byte length could not be established.`
      );
      return;
    }
    this.onScalarFinding(
      id,
      length <= limit ? "pass" : "fail",
      start,
      `${type} has ${length} decoded bytes; the limit is ${limit}.`
    );
  }

  getString() {
    const start = this.tokenEnd;
    const result = super.getString();
    if (this.onScalarFinding) {
      this.noteLength(
        STRING,
        start,
        literalLength(this.stream.bytes, start, this.tokenEnd),
        32767,
        "Literal string"
      );
    }
    return result;
  }

  getName() {
    const start = this.tokenEnd;
    const result = super.getName();
    if (this.onScalarFinding) {
      const bytes = this.stream.getByteRange(start + 1, this.tokenEnd);
      const malformedEscape =
        bytes.includes(0x23) && /#(?![0-9a-f]{2})/i.test(bytesToString(bytes));
      this.noteLength(
        NAME,
        start,
        malformedEscape || !this.scalarTokenDelimited
          ? null
          : result.name.length,
        127,
        "PDF name"
      );
    }
    return result;
  }

  getNumber() {
    const start = this.tokenEnd;
    const result = super.getNumber();
    const note = this.onScalarFinding;
    if (!note) {
      return result;
    }
    const raw = bytesToString(this.stream.getByteRange(start, this.tokenEnd));
    if (!this.scalarTokenDelimited || !NUMBER_TOKEN.test(raw)) {
      for (const id of NUMBER_RULES) {
        note(id, "unknown", start, "The PDF number token is malformed.");
      }
      return result;
    }
    const [whole, fraction] = raw.replace(/^[+-]/, "").split(".");
    const magnitude = whole.replace(/^0+/, "");
    if (fraction === undefined) {
      const belowLimit = withinIntegerLimit(
        magnitude,
        raw.startsWith("-") ? "2147483648" : "2147483647"
      );
      note(
        INTEGER,
        belowLimit ? "pass" : "fail",
        start,
        "PDF integers must lie between -2147483648 and 2147483647."
      );
      return result;
    }
    // Compare normalized decimal digits, preserving the token's real type
    // and avoiding binary rounding or underflow when close to either limit.
    let lastDigit = fraction.length;
    while (lastDigit > 0 && fraction[lastDigit - 1] === "0") {
      lastDigit--;
    }
    const significantFraction = fraction.slice(0, lastDigit);
    const validMaximum =
      withinIntegerLimit(magnitude, MAX_REAL) &&
      (magnitude !== MAX_REAL || !significantFraction);
    const validMinimum =
      magnitude ||
      !significantFraction ||
      significantFraction >= MIN_REAL_FRACTION;
    note(
      REAL_MAX,
      validMaximum ? "pass" : "fail",
      start,
      "The magnitude of a PDF real must not exceed 3.403 × 10^38."
    );
    note(
      REAL_MIN,
      validMinimum ? "pass" : "fail",
      start,
      "A non-zero PDF real must have a magnitude of at least 1.175 × 10^-38."
    );
    return result;
  }
}

export { PdfAScalarLexer, SCALAR_RULES };
