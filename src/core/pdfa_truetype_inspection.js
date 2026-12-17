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

import { getGlyphsUnicode, isAdobeGlyphName } from "./glyphlist.js";
import { MacRomanEncoding, StandardEncoding } from "./encodings.js";
import {
  readSymbolicTrueType as readPdfASymbolicTrueType,
  readTrueTypeMapping,
  sfntSignature,
  trueTypeGlyphCount,
} from "../../packages/pdfa-validator/index.js";
import { MacStandardGlyphOrdering } from "./fonts_utils.js";

const macintosh = new TextDecoder("macintosh");

// ISO 32000-1, Table 115: these Macintosh Roman glyph names differ from
// those in the PDF MacRomanEncoding array.
const macGlyphNames = MacRomanEncoding.slice();
for (const [code, name] of [
  [173, "notequal"],
  [176, "infinity"],
  [178, "lessequal"],
  [179, "greaterequal"],
  [182, "partialdiff"],
  [183, "summation"],
  [184, "product"],
  [185, "pi"],
  [186, "integral"],
  [189, "Omega"],
  [195, "radical"],
  [197, "approxequal"],
  [198, "Delta"],
  [215, "lozenge"],
  [219, "Euro"],
  [240, "apple"],
]) {
  macGlyphNames[code] = name;
}

// A string proves a Unicode mapping, undefined is a verified absence, and
// null indicates unsupported or unverified input. Only original, embedded
// non-symbolic TrueType programs are passed to this reader.
function readPdfATrueTypeUnicode(
  bytes,
  getName,
  { nativeEncoding = false } = {}
) {
  const mapping = readTrueTypeMapping(bytes, {
    nativeEncoding,
    standardGlyphNames: MacStandardGlyphOrdering,
  });
  if (!mapping) {
    return null;
  }
  const glyphsUnicode = getGlyphsUnicode();
  return code => {
    if (nativeEncoding) {
      const gid = mapping.glyphIndex(code);
      if (gid === null) {
        return null;
      }
      return gid && isAdobeGlyphName(macGlyphNames[code])
        ? macintosh.decode(Uint8Array.of(code))
        : undefined;
    }
    const name = getName(code) || StandardEncoding[code];
    if (!name || name === ".notdef" || !isAdobeGlyphName(name)) {
      return undefined;
    }
    const unicode = glyphsUnicode[name];
    if (unicode === undefined) {
      // The glyph list name stands for a sequence, not a scalar cmap key.
      return null;
    }
    const charCode = mapping.usesMac ? macGlyphNames.indexOf(name) : unicode;
    const gid =
      charCode >= 0 && charCode <= 0xffff ? mapping.glyphIndex(charCode) : 0;
    if (gid === null) {
      return null;
    }
    if (gid) {
      return String.fromCodePoint(unicode);
    }
    const postGid = mapping.postGlyphIndex(name);
    if (postGid === null) {
      return null;
    }
    return postGid ? String.fromCodePoint(unicode) : undefined;
  };
}

export {
  readPdfASymbolicTrueType,
  readPdfATrueTypeUnicode,
  sfntSignature,
  trueTypeGlyphCount,
};
