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
  if (!digits.length || digits.length % 4) {
    return false;
  }
  try {
    utf16.decode(
      Uint8Array.from(digits.match(/../g), byte => parseInt(byte, 16))
    );
    return true;
  } catch {
    return false;
  }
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
  const mapped = new Set();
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
    if (i <= start || i >= end || (!codespace && token !== "beginbfchar")) {
      return null;
    }
    const count = /^\d+$/.test(tokens[i - 1]) ? Number(tokens[i - 1]) : -1;
    const stop = i + 1 + 2 * count;
    if (
      count < 0 ||
      stop >= end ||
      tokens[stop] !== (codespace ? "endcodespacerange" : "endbfchar")
    ) {
      return null;
    }
    for (let j = i + 1; j < stop; j += 2) {
      const code = identityCode(tokens[j]);
      if (code < 0) {
        return null;
      }
      if (codespace) {
        const high = identityCode(tokens[j + 1]);
        if (high < code || codespaces.length >= 32) {
          return null;
        }
        codespaces.push([code, high]);
      } else {
        if (mapped.has(code) || !unicodeDestination(tokens[j + 1])) {
          return null;
        }
        mapped.add(code);
      }
    }
    i = stop;
  }

  codespaces.sort((a, b) => a[0] - b[0]);
  const contains = code =>
    codespaces.some(([low, high]) => code >= low && code <= high);
  if (
    !codespaces.length ||
    codespaces.some(([low], i) => i && low <= codespaces[i - 1][1]) ||
    [...mapped].some(code => !contains(code))
  ) {
    return null;
  }
  return { contains, mapped };
}

export { readIdentityUnicodeMap };
