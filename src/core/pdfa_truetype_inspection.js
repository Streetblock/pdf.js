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
import {
  inspectNativeTrueType,
  readTrueTypeMapping,
  sfntSignature,
  trueTypeGlyphCount,
} from "../../packages/pdfa-validator/index.js";
import { MacRomanEncoding, StandardEncoding } from "./encodings.js";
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

// Symbolic fonts and fonts with no Encoding use the original byte mapping.
// A missing native cmap proves missing coverage, but cannot select .notdef.
function readPdfANativeTrueType(bytes, { symbolic }) {
  const mapping = inspectNativeTrueType(bytes);
  if (!mapping) {
    return null;
  }
  if (mapping.status === "missing") {
    const missing = {
      present: false,
      missingMapping: true,
      // Only used when there is no explicit ToUnicode destination.
      unicodeStatus: "fail",
    };
    return () => missing;
  }
  return code => {
    const gid = mapping.glyphIndex(code);
    if (gid === null) {
      // Keep malformed symbolic mappings inconclusive. An out-of-range
      // result from a reconstructed symbol page is not a verified GID.
      return !symbolic && mapping.isGlyphIndexOutOfRange(code)
        ? { present: false, unicodeStatus: "unknown" }
        : null;
    }
    let unicodeStatus = "unknown";
    if (mapping.usesMac) {
      unicodeStatus =
        gid && isAdobeGlyphName(macGlyphNames[code]) ? "pass" : "fail";
    }
    return { present: gid !== 0, notdef: gid === 0, unicodeStatus };
  };
}

// A ToUnicode destination and a declared glyph name can establish text
// semantics even when the font does not define the selected glyph. Keep
// both results separate and look only at the original program.
function readPdfATrueType(bytes, { names, nativeEncoding, implicitBase }) {
  if (nativeEncoding) {
    const lookup = readPdfANativeTrueType(bytes, { symbolic: false });
    return lookup ? { lookup } : null;
  }
  const mapping = readTrueTypeMapping(bytes, {
    standardGlyphNames: MacStandardGlyphOrdering,
  });
  if (!mapping) {
    return null;
  }
  const glyphsUnicode = getGlyphsUnicode();
  const unknown = { unicodeStatus: "unknown" };
  const outside = { present: false, unicodeStatus: "unknown" };
  function resolve(code) {
    const name = names[code] || (implicitBase && StandardEncoding[code]);
    if (!name || name === ".notdef") {
      return { unicodeStatus: "fail" };
    }
    const adobeName = isAdobeGlyphName(name);
    const unicode = adobeName ? glyphsUnicode[name] : undefined;
    if (unicode === undefined) {
      // Private names and Adobe sequences have no scalar Unicode cmap key.
      // Never strip suffixes or synthesize a Unicode value from the name.
      const gid = mapping.postGlyphIndex(name);
      return {
        present: gid === null ? undefined : gid !== 0,
        unicodeStatus: adobeName ? "unknown" : "fail",
      };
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
  readPdfANativeTrueType,
  readPdfATrueType,
  sfntSignature,
  trueTypeGlyphCount,
};
