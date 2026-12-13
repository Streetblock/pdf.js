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

const HEX_STRING_RULES = ["6.1.6-1", "6.1.6-2"];

function isWhite(byte) {
  return (
    byte === 0 ||
    byte === 9 ||
    byte === 10 ||
    byte === 12 ||
    byte === 13 ||
    byte === 32
  );
}

function eolSize(bytes, offset) {
  if (bytes[offset] === 13) {
    return bytes[offset + 1] === 10 ? 2 : 1;
  }
  return bytes[offset] === 10 ? 1 : 0;
}

function isDelimiter(byte) {
  return isWhite(byte) || "()<>[]{}/%".includes(String.fromCharCode(byte));
}

function hasToken(bytes, offset, token) {
  return (
    offset >= 0 &&
    offset + token.length <= bytes.length &&
    bytesToString(bytes.subarray(offset, offset + token.length)) === token &&
    (offset + token.length === bytes.length ||
      isDelimiter(bytes[offset + token.length]))
  );
}

function skipWhite(bytes, offset, limit) {
  while (offset < limit) {
    if (isWhite(bytes[offset])) {
      offset++;
    } else if (bytes[offset] === 37) {
      while (offset < limit && !eolSize(bytes, offset)) {
        offset++;
      }
    } else {
      break;
    }
  }
  return offset;
}

function inspectPdfAHexString(
  { offset, count, invalidOffset, complete },
  note
) {
  const [even, alphabet] = HEX_STRING_RULES;
  if (!complete) {
    for (const id of HEX_STRING_RULES) {
      note(
        id,
        "unknown",
        offset,
        "The hexadecimal string has no confirmed closing delimiter."
      );
    }
    return;
  }
  const odd = count % 2 !== 0;
  note(
    even,
    odd ? "fail" : "pass",
    offset,
    odd
      ? `Hexadecimal string contains ${count} non-whitespace bytes; an even number is required.`
      : "Even number of non-whitespace bytes in the hexadecimal string."
  );
  note(
    alphabet,
    invalidOffset === null ? "pass" : "fail",
    invalidOffset ?? offset,
    invalidOffset === null
      ? "The hexadecimal string contains only hexadecimal digits and PDF whitespace."
      : "The hexadecimal string contains a byte outside the hexadecimal alphabet and PDF whitespace."
  );
}

export {
  eolSize,
  hasToken,
  HEX_STRING_RULES,
  inspectPdfAHexString,
  isDelimiter,
  isWhite,
  skipWhite,
};
