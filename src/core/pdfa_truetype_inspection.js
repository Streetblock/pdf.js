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

// A ToUnicode destination and a declared glyph name can establish text
// semantics even when the font does not define the selected glyph. Keep
// both results separate and look only at the original program.
function readPdfATrueType(bytes, { names, nativeEncoding, implicitBase }) {
  const mapping = readTrueTypeMapping(bytes, {
    nativeEncoding,
    standardGlyphNames: MacStandardGlyphOrdering,
  });
  if (!mapping) {
    return null;
  }
  const glyphsUnicode = getGlyphsUnicode();
  const unknown = { unicodeStatus: "unknown" };
  const outside = { present: false, unicodeStatus: "unknown" };
  function resolve(code) {
    if (nativeEncoding) {
      const gid = mapping.glyphIndex(code);
      if (gid === null) {
        return mapping.isGlyphIndexOutOfRange(code) ? outside : unknown;
      }
      return {
        present: gid !== 0,
        unicodeStatus:
          gid && isAdobeGlyphName(macGlyphNames[code]) ? "pass" : "fail",
      };
    }
    const name = names[code] || (implicitBase && StandardEncoding[code]);
    if (!name || name === ".notdef" || !isAdobeGlyphName(name)) {
      return { unicodeStatus: "fail" };
    }
    const unicode = glyphsUnicode[name];
    if (unicode === undefined) {
      // A sequence is not a scalar cmap key.
      return unknown;
    }
    const charCode = mapping.usesMac ? macGlyphNames.indexOf(name) : unicode;
    let gid =
      charCode >= 0 && charCode <= 0xffff ? mapping.glyphIndex(charCode) : 0;
    if (gid === null) {
      return mapping.isGlyphIndexOutOfRange(charCode) ? outside : unknown;
    }
    if (gid === 0) {
      gid = mapping.postGlyphIndex(name);
    }
    // An absent mapping after both lookups proves missing coverage, but
    // does not establish explicit .notdef use.
    return gid === null
      ? unknown
      : {
          present: gid !== 0,
          unicodeStatus: gid ? "pass" : "fail",
        };
  }
  const cache = [];
  return {
    hasWindowsUnicode: mapping.hasWindowsUnicode,
    lookup(code) {
      return (cache[code] ??= resolve(code));
    },
  };
}

export {
  readPdfASymbolicTrueType,
  readPdfATrueType,
  sfntSignature,
  trueTypeGlyphCount,
};
