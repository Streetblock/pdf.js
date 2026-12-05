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
const MAX_DESTINATION_BYTES = 512;
const utf16 = new TextDecoder("utf-16be", { fatal: true, ignoreBOM: true });

function hex(token) {
  return /^<[\da-f\s]+>$/i.test(token ?? "")
    ? token.slice(1, -1).replaceAll(/\s/g, "")
    : "";
}

function identityCode(token) {
  const digits = hex(token);
  return digits.length === 4 ? parseInt(digits, 16) : -1;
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

// For two-byte Identity codes, a codespace is a rectangle, not a numeric
// interval. The low and high bounds apply separately to each byte.
function containsCode([low, high], code) {
  return (
    code >> 8 >= low >> 8 &&
    code >> 8 <= high >> 8 &&
    (code & 255) >= (low & 255) &&
    (code & 255) <= (high & 255)
  );
}

function overlappingCodespaces(codespaces) {
  return codespaces.some(([low, high], i) =>
    codespaces
      .slice(i + 1)
      .some(
        ([otherLow, otherHigh]) =>
          low >> 8 <= otherHigh >> 8 &&
          otherLow >> 8 <= high >> 8 &&
          (low & 255) <= (otherHigh & 255) &&
          (otherLow & 255) <= (high & 255)
      )
  );
}

function lookupMapping(mappings, code) {
  let first = 0;
  let last = mappings.length - 1;
  while (first <= last) {
    const index = (first + last) >> 1;
    const { low, high, value, values } = mappings[index];
    if (code < low) {
      last = index - 1;
    } else if (code > high) {
      first = index + 1;
    } else {
      const offset = code - low;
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
function readIdentityUnicodeMap(bytes) {
  const text = bytesToString(bytes);
  const lexer =
    /\s+|%[^\r\n]*|\((?:\\[\s\S]|[^\\()])*\)|<<|>>|<[\da-f\s]+>|\[|\]|[^\s<>()%[\]{}]+/giy;
  const tokens = [];
  while (lexer.lastIndex < text.length) {
    const token = lexer.exec(text)?.[0];
    if (!token || tokens.length >= MAX_TOKENS || token === "usecmap") {
      return null;
    }
    if (!/^[\s%]/.test(token)) {
      tokens.push(token);
    }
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
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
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
      (!codespace && !range && token !== "beginbfchar")
    ) {
      return null;
    }
    const count = /^\d+$/.test(tokens[i - 1]) ? Number(tokens[i - 1]) : -1;
    let cursor = i + 1;
    if (count < 0 || count > (end - cursor) / 2) {
      return null;
    }
    for (let row = 0; row < count; row++) {
      const low = identityCode(tokens[cursor++]);
      if (low < 0) {
        return null;
      }
      if (codespace) {
        const high = identityCode(tokens[cursor++]);
        if (
          high < low ||
          (high & 255) < (low & 255) ||
          codespaces.length >= 32
        ) {
          return null;
        }
        codespaces.push([low, high]);
      } else if (range) {
        const high = identityCode(tokens[cursor++]);
        // A range spanning leading bytes may need multidimensional decoding.
        if (high < low || high >> 8 !== low >> 8) {
          return null;
        }
        const destination = readRangeDestination(tokens, cursor, high - low);
        if (!destination) {
          return null;
        }
        const { next, value, values } = destination;
        mappings.push({ low, high, value, values });
        cursor = next;
      } else {
        const value = unicodeDestination(tokens[cursor++]);
        if (value === undefined) {
          return null;
        }
        mappings.push({ low, high: low, value });
      }
    }
    if (cursor >= end || tokens[cursor] !== `end${token.slice(5)}`) {
      return null;
    }
    i = cursor;
  }

  mappings.sort((a, b) => a.low - b.low);
  const contains = code => codespaces.some(space => containsCode(space, code));
  if (
    !codespaces.length ||
    overlappingCodespaces(codespaces) ||
    mappings.some(
      ({ low, high }, i) =>
        (i > 0 && low <= mappings[i - 1].high) ||
        !codespaces.some(
          space => containsCode(space, low) && containsCode(space, high)
        )
    )
  ) {
    return null;
  }
  return { contains, lookup: code => lookupMapping(mappings, code) };
}

export { readIdentityUnicodeMap };
