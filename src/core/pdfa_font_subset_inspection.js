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

import { Dict, isName, Name } from "./primitives.js";
import {
  readPdfACffProgram,
  readPdfAType1Glyphs,
} from "./pdfa_type1_inspection.js";
import { BaseStream } from "./base_stream.js";

const CHAR_SET = "6.2.11.4.2-1";
const CID_SET = "6.2.11.4.2-2";
const SUBSET_RULES = [CHAR_SET, CID_SET];
const SUBSET_NAME = /^[A-Z]{6}\+/;
const PROGRAM_KEYS = ["FontFile", "FontFile2", "FontFile3"];

function absent(value) {
  return value === undefined || value === null;
}

function plainStream(host, stream) {
  return (
    stream instanceof BaseStream &&
    stream.dict instanceof Dict &&
    host.usesSupportedFilter(stream) &&
    ["F", "DP", "DecodeParms"].every(key =>
      absent(host.field(stream.dict, key))
    )
  );
}

async function subsetBytes(host, stream, limit) {
  if (!plainStream(host, stream)) {
    return null;
  }
  const budget = host.subsetBudget;
  const bytes = await host.bytes(stream, budget);
  if (!bytes || bytes.length > Math.min(limit, budget.parseBytes)) {
    return null;
  }
  budget.parseBytes -= bytes.length;
  return bytes;
}

// ISO 32000-1, Table 122. The string contains PDF names in any order.
// /.notdef is implicit. Preserve the byte spelling including #xx escapes:
// neither a Unicode extraction map nor a font Encoding lists every glyph.
function charSetMismatch(value, source, budget) {
  if (
    typeof value !== "string" ||
    value.length > Math.min(budget.parseBytes, 65535)
  ) {
    return null;
  }
  budget.parseBytes -= value.length;
  const { bytes, format, length1, length2, length3 } = source;
  const glyphs =
    format === "Type1"
      ? readPdfAType1Glyphs(bytes, length1, length2, length3)
      : readPdfACffProgram(bytes, format)?.glyphs;
  if (!glyphs) {
    return null;
  }
  const expected = new Set(glyphs);
  if (expected.size > budget.glyphs) {
    return null;
  }
  budget.glyphs -= expected.size;
  expected.delete(".notdef");
  const declared = new Set();
  const token =
    /[\0\t\n\f\r ]+|\/((?:[^\0\t\n\f\r ()<>[\]{}/%#]|#[\da-f]{2})+)/iy;
  let at = 0;
  while (at < value.length) {
    const match = token.exec(value);
    if (!match) {
      return "CharSet is not a sequence of PDF names.";
    }
    at = token.lastIndex;
    if (match[1]) {
      declared.add(
        match[1].replaceAll(/#([\da-f]{2})/gi, (_, hex) =>
          String.fromCharCode(parseInt(hex, 16))
        )
      );
    }
  }
  declared.delete(".notdef");
  for (const name of expected) {
    if (!declared.delete(name)) {
      return "CharSet omits the embedded glyph /" + name + ".";
    }
  }
  return declared.size
    ? "CharSet lists a name absent from the embedded font."
    : "";
}

// ISO 32000-1, 9.8.3 orders CIDs most-significant bit first. For Type 2 an
// Identity map addresses all original GIDs including empty glyphs (space).
// An explicit map instead addresses CIDs, which may be sparse or aliases.
async function cidSetMismatch(host, font, type, value, program) {
  const declared = await subsetBytes(host, value, 8192);
  if (!declared) {
    return null;
  }
  const budget = host.subsetBudget;
  let count, cids, mapping;
  if (isName(type, "CIDFontType0")) {
    const { bytes, format } = program.source;
    cids = readPdfACffProgram(bytes, format, true)?.glyphs;
    if (!cids) {
      return null;
    }
    count = cids.length;
  } else {
    if (!program.glyphCount) {
      return null;
    }
    const map = host.field(font, "CIDToGIDMap");
    count = program.glyphCount;
    if (!isName(map, "Identity")) {
      mapping = await subsetBytes(host, map, 131072);
      if (!mapping?.length || mapping.length % 2 || mapping[0] || mapping[1]) {
        return null;
      }
      count = mapping.length / 2;
    }
  }
  if (count > budget.glyphs) {
    return null;
  }
  budget.glyphs -= count;
  const extra = Uint8Array.from(declared);
  let missing = null;
  for (let i = 0; i < count; i++) {
    const cid = cids ? cids[i] : i;
    if (mapping) {
      const gid = (mapping[i * 2] << 8) | mapping[i * 2 + 1];
      if (gid >= program.glyphCount) {
        return null;
      }
      if (i && !gid) {
        // A hole mapping to .notdef cannot establish a distinct glyph.
        if (declared[i >> 3] & (0x80 >> (i & 7))) {
          return null;
        }
        continue;
      }
    }
    const bit = 0x80 >> (cid & 7);
    if (!(declared[cid >> 3] & bit)) {
      missing ??= cid;
    } else {
      extra[cid >> 3] &= ~bit;
    }
  }
  if (missing !== null) {
    return "CIDSet omits embedded CID " + missing + ".";
  }
  return extra.some(byte => byte)
    ? "CIDSet identifies a CID outside the embedded subset."
    : "";
}

async function inspectPdfAFontSubset(host, font, path) {
  const type = host.field(font, "Subtype");
  const type1 = isName(type, "Type1") || isName(type, "MMType1");
  if (
    !type1 &&
    !isName(type, "CIDFontType0") &&
    !isName(type, "CIDFontType2")
  ) {
    return;
  }
  const key = type1 ? "CharSet" : "CIDSet";
  const rule = type1 ? CHAR_SET : CID_SET;
  const location = path + "/FontDescriptor/" + key;
  const unknown = () =>
    host.note(
      rule,
      "unknown",
      location,
      "The complete embedded glyph inventory or its /" +
        key +
        " could not be established."
    );
  const descriptor = host.field(font, "FontDescriptor");
  if (absent(descriptor)) {
    return;
  }
  if (!(descriptor instanceof Dict)) {
    unknown();
    return;
  }
  const declared = host.field(descriptor, key);
  if (
    absent(declared) ||
    !PROGRAM_KEYS.some(k => !absent(descriptor.getRaw(k)))
  ) {
    return;
  }
  const base = host.field(font, "BaseFont");
  const name = host.field(descriptor, "FontName");
  if (
    !(base instanceof Name) ||
    !(name instanceof Name) ||
    base.name !== name.name
  ) {
    unknown();
    return;
  }
  if (!SUBSET_NAME.test(base.name)) {
    return;
  }
  const files = PROGRAM_KEYS.map(k => host.field(descriptor, k)).filter(
    file => !absent(file)
  );
  if (files.length !== 1 || !plainStream(host, files[0])) {
    unknown();
    return;
  }
  const program = await host.embedded(
    { target: font, inspectRepertoire: true },
    host.subsetBudget
  );
  if (!program.source) {
    unknown();
    return;
  }
  const mismatch = type1
    ? charSetMismatch(declared, program.source, host.subsetBudget)
    : await cidSetMismatch(host, font, type, declared, program);
  if (mismatch === null) {
    unknown();
  } else {
    host.note(
      rule,
      mismatch ? "fail" : "pass",
      location,
      mismatch || key + " agrees with the full original embedded subset."
    );
  }
}

export { inspectPdfAFontSubset, SUBSET_RULES };
