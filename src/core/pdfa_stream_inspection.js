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

import { eolSize, hasToken, isWhite, skipWhite } from "./pdfa_raw_syntax.js";
import { bytesToString } from "../shared/util.js";

const STREAM_LENGTH = "6.1.7.1-1";
const STREAM_EOL = "6.1.7.1-2";
const ENDSTREAM = "endstream";
const ENDOBJ = "endobj";
const MAX_CLOSING_SEARCH = 64 * 1024;
const MAX_MARKERS = 64;

function followedByXrefFooter(bytes, at, boundary, xrefOffset) {
  const suffix = bytesToString(
    bytes.subarray(at, Math.min(at + 128, boundary))
  );
  const match =
    /^startxref[ \t]*(?:\r\n|\r|\n)[ \t]*(\d+)[ \t]*(?:\r\n|\r|\n)%%EOF(?=[\r\n]|$)/.exec(
      suffix
    );
  return (
    match &&
    Number(match[1]) === xrefOffset &&
    skipWhite(bytes, at + match[0].length, boundary) === boundary
  );
}

function streamEnd(bytes, start, boundary, length, xrefOffset) {
  function closesObject(marker) {
    if (
      marker < start ||
      marker + ENDSTREAM.length >= boundary ||
      !hasToken(bytes, marker, ENDSTREAM)
    ) {
      return false;
    }
    const endObject = skipWhite(bytes, marker + ENDSTREAM.length, boundary);
    if (
      endObject + ENDOBJ.length > boundary ||
      !hasToken(bytes, endObject, ENDOBJ)
    ) {
      return false;
    }
    const next = skipWhite(bytes, endObject + ENDOBJ.length, boundary);
    // At the end of a revision the xref stream precedes its own footer.
    return (
      next === boundary ||
      (xrefOffset !== null &&
        followedByXrefFooter(bytes, next, boundary, xrefOffset))
    );
  }

  if (length !== null && length < boundary - start) {
    const expected = start + length;
    const afterEol = expected + eolSize(bytes, expected);
    if (closesObject(afterEol)) {
      return afterEol;
    }
  }

  // Follow the raw object layout to distinguish an actual terminator from
  // the same byte sequence inside compressed data, text, or a comment.
  const earliest = Math.max(start, boundary - MAX_CLOSING_SEARCH);
  const tail = bytesToString(bytes.subarray(earliest, boundary));
  let index = tail.lastIndexOf(ENDSTREAM);
  for (let count = 0; index >= 0 && count < MAX_MARKERS; count++) {
    const marker = earliest + index;
    let prefix = marker;
    while (
      prefix > earliest &&
      bytes[prefix - 1] !== 10 &&
      bytes[prefix - 1] !== 13
    ) {
      prefix--;
    }
    while (prefix < marker && isWhite(bytes[prefix])) {
      prefix++;
    }
    if (bytes[prefix] !== 37 && closesObject(marker)) {
      return marker;
    }
    index = index > 0 ? tail.lastIndexOf(ENDSTREAM, index - 1) : -1;
  }
  return null;
}

function inspectPdfAStreamBounds(
  bytes,
  { streamOffset, boundary, xrefOffset, length, unreadable }
) {
  const findings = [];
  const note = (id, status, detail) => findings.push({ id, status, detail });
  const usableLength = Number.isSafeInteger(length) && length >= 0;
  if (!usableLength && length !== unreadable) {
    note(
      STREAM_LENGTH,
      "fail",
      "The stream /Length must be a nonnegative integer."
    );
  }

  let lineEnd = streamOffset;
  while (
    lineEnd < Math.min(boundary, streamOffset + 256) &&
    isWhite(bytes[lineEnd]) &&
    !eolSize(bytes, lineEnd)
  ) {
    lineEnd++;
  }
  const opening = eolSize(bytes, lineEnd);
  const startsWithEol =
    lineEnd === streamOffset && (opening === 2 || bytes[streamOffset] === 10);
  const start = opening ? lineEnd + opening : null;
  const marker =
    start !== null && start < boundary
      ? streamEnd(
          bytes,
          start,
          boundary,
          usableLength ? length : null,
          xrefOffset
        )
      : null;
  const closing =
    marker !== null && (bytes[marker - 1] === 10 || bytes[marker - 1] === 13);
  if (!startsWithEol || (marker !== null && !closing)) {
    note(
      STREAM_EOL,
      "fail",
      !startsWithEol
        ? "The stream keyword must be followed immediately by LF or CRLF."
        : "The endstream keyword must be preceded immediately by an end-of-line marker."
    );
  } else {
    note(
      STREAM_EOL,
      marker === null ? "unknown" : "pass",
      marker === null
        ? "The closing stream boundary could not be established."
        : "Both stream line endings checked."
    );
  }

  if (length === unreadable || (usableLength && marker === null)) {
    note(
      STREAM_LENGTH,
      "unknown",
      "The declared length or raw stream boundary could not be established."
    );
  } else if (usableLength) {
    const separator = closing
      ? 1 + Number(bytes[marker - 1] === 10 && bytes[marker - 2] === 13)
      : 0;
    const measured = marker - separator - start;
    // CR/LF can represent a CR in the raw payload followed by an LF separator.
    const valid =
      length === measured || (separator === 2 && length === measured + 1);
    note(
      STREAM_LENGTH,
      valid ? "pass" : "fail",
      valid
        ? "Declared length matches the encoded bytes."
        : `Declared /Length ${length} does not match the ${Math.max(0, measured)} encoded bytes before endstream.`
    );
  }
  return {
    findings,
    endObject:
      marker === null
        ? null
        : skipWhite(bytes, marker + ENDSTREAM.length, boundary),
  };
}

export { inspectPdfAStreamBounds };
