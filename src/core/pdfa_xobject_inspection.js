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

import { Dict, isName, Name, Ref } from "./primitives.js";
import { BaseStream } from "./base_stream.js";
import { PdfARuleApplicability } from "./pdfa_rule_applicability.js";
import { renderingIntentStatus } from "./pdfa_graphics_state_inspection.js";
import { UNREADABLE_PDF_A_OBJECT as UNKNOWN } from "./pdfa_object_inspection.js";

const ALTERNATES = "6.2.8-1",
  OPI = "6.2.8-2",
  INTERPOLATE = "6.2.8-3",
  BITS = "6.2.8-4",
  MASK_BITS = "6.2.8-5",
  FORM = "6.2.9-1",
  REFERENCE = "6.2.9-2",
  POSTSCRIPT = "6.2.9-3",
  INTENT = "6.2.6-1";
const IMAGE_RULES = [ALTERNATES, OPI, INTERPOLATE, BITS, MASK_BITS];
const XOBJECT_RULES = [...IMAGE_RULES, FORM, REFERENCE, POSTSCRIPT];
const ALL = [...XOBJECT_RULES, INTENT];
const JPEG2000_RULES = [
  "6.2.8.3-1",
  "6.2.8.3-2",
  "6.2.8.3-3",
  "6.2.8.3-4",
  "6.2.8.3-5",
];
const MAX_OBJECTS = 8192;
const MAX_FILTERS = 32;
const absent = value => value === undefined || value === null;

class PdfAXObjectInspection {
  constructor(host) {
    this.host = host;
    this.jpeg2000 = new PdfARuleApplicability(
      JPEG2000_RULES,
      "No JPEG 2000 image was found in the inspected content."
    );
    this.inlineImages = new Map();
    this.incompleteScopes = new Map();
    this.seen = new Set();
    this.maskSeen = new Set();
    this.remaining = MAX_OBJECTS;
  }

  incomplete(scope, path) {
    if (scope) {
      this.incompleteScopes.set(scope, path);
    } else {
      this.unknown(path);
    }
  }

  unknown(path, rules = ALL) {
    this.host.unknown(rules, path, "The XObject evidence is incomplete.");
    if (rules === ALL) {
      this.jpeg2000.unknown(path, "The image usage could not be established.");
    }
  }

  inline(scope, dict, path) {
    if (this.remaining-- <= 0) {
      this.incomplete(scope, path);
      return;
    }
    let entries = this.inlineImages.get(scope);
    if (!entries) {
      this.inlineImages.set(scope, (entries = []));
    }
    entries.push({ dict, path });
  }

  // The resource graph is complete only after PdfAResourceInspection.finish().
  // An unused Form may itself contain Do operators and inline images.
  finish(resources) {
    for (const id of resources.used) {
      const scope = resources.scopes.get(id);
      if (!scope) {
        continue;
      }
      if (scope.finding && scope.finding.status !== "pass") {
        // A missing resource may hide nested images, e.g. in a pattern,
        // a soft-mask Form or a Type 3 glyph.
        this.jpeg2000.unknown(
          scope.finding.location,
          "A referenced resource could not be inspected."
        );
      }
      if (this.incompleteScopes.has(scope)) {
        this.unknown(this.incompleteScopes.get(scope));
      }
      for (const { dict, path } of this.inlineImages.get(scope) ?? []) {
        this.check(POSTSCRIPT, true, path, "Inline image.");
        this.image(dict, path, true, false, 0);
      }
      for (const [stream, path] of scope.xobjects) {
        this.external(stream, path);
      }
    }
    for (const [id, scope] of resources.scopes) {
      if (
        !scope.glyphFont ||
        !resources.used.has(scope.glyphFont) ||
        resources.used.has(id)
      ) {
        continue;
      }
      const path =
        this.incompleteScopes.get(scope) ??
        this.inlineImages.get(scope)?.[0]?.path ??
        scope.xobjects.values().next().value;
      if (path) {
        this.jpeg2000.unknown(
          path,
          "The use of a Type 3 glyph containing possible images is uncertain."
        );
      }
    }
  }

  // Detect the image encoding without opening or trusting the codestream.
  // Only used images reach this point, not arbitrary streams or unused
  // entries in a resource dictionary (ISO WG decision A010).
  imageFilters(dict, path, inline, filter) {
    if (!inline && !absent(this.host.resolve(dict.getRaw("F")))) {
      this.jpeg2000.unknown(
        path + "/F",
        "The image refers to an external stream."
      );
      return;
    }
    if (absent(filter)) {
      return;
    }
    path += "/Filter";
    const filters = Array.isArray(filter) ? filter : [filter];
    if (filters.length > MAX_FILTERS) {
      this.jpeg2000.unknown(path, "Image filter inspection limit reached.");
      return;
    }
    for (const raw of filters) {
      const name = inline ? raw : this.host.resolve(raw);
      if (isName(name, "JPXDecode")) {
        this.jpeg2000.present(path, "An image declares the JPXDecode filter.");
      } else if (!(name instanceof Name) || isName(name, "JPX")) {
        this.jpeg2000.unknown(
          path,
          "The image filter is unresolved or ambiguous."
        );
      }
    }
  }

  thumbnail(value, path) {
    if (!(value instanceof BaseStream) || !(value.dict instanceof Dict)) {
      this.jpeg2000.unknown(path, "The thumbnail could not be inspected.");
      return;
    }
    this.imageFilters(
      value.dict,
      path,
      false,
      this.host.resolve(value.dict.getRaw("Filter"))
    );
  }

  check(id, ok, path, detail) {
    if (ok === UNKNOWN) {
      this.unknown(path, [id]);
    } else {
      this.host.note(
        id,
        ok ? "pass" : "fail",
        path,
        ok ? "Checked the XObject dictionary." : detail
      );
    }
  }

  external(
    stream,
    path,
    { appearance = false, explicitMask = false, depth = 0 } = {}
  ) {
    if (
      !(stream instanceof BaseStream) ||
      !(stream.dict instanceof Dict) ||
      depth > 32
    ) {
      this.unknown(path);
      return;
    }
    const { dict } = stream;
    const identity = dict.objId || dict;
    const seen = explicitMask ? this.maskSeen : this.seen;
    if (seen.has(identity)) {
      return;
    }
    if (this.remaining-- <= 0) {
      this.unknown(path);
      return;
    }
    seen.add(identity);
    const get = key => this.host.resolve(dict.getRaw(key));
    const subtype = get("Subtype");
    if (isName(subtype, "PS")) {
      this.check(
        POSTSCRIPT,
        false,
        path + "/Subtype",
        "PostScript XObjects are prohibited."
      );
      return;
    }
    if (isName(subtype, "Image")) {
      this.check(POSTSCRIPT, true, path, "");
      this.image(dict, path, false, explicitMask, depth);
      return;
    }
    if (!isName(subtype, "Form") && !(appearance && absent(subtype))) {
      this.unknown(path + "/Subtype");
      return;
    }
    this.check(POSTSCRIPT, true, path, "");
    const type = get("Type");
    if ((!absent(type) && !isName(type, "XObject")) || !absent(get("Ref"))) {
      this.jpeg2000.unknown(
        path,
        "The Form is external or has an invalid type."
      );
    }
    for (const key of ["OPI", "PS", "Subtype2", "Ref"]) {
      const value = get(key);
      const ok = key === "Subtype2" ? !isName(value, "PS") : absent(value);
      this.check(
        key === "Ref" ? REFERENCE : FORM,
        value === UNKNOWN ? UNKNOWN : ok,
        path + "/" + key,
        "The Form XObject contains a prohibited entry."
      );
    }
  }

  image(dict, path, inline, explicitMask, depth) {
    const get = (key, alias) => {
      const value = dict.getRaw(key);
      if (!inline) {
        return this.host.resolve(value);
      }
      const short = alias ? dict.getRaw(alias) : null;
      if (
        value instanceof Ref ||
        short instanceof Ref ||
        (!absent(short) && !absent(value) && short !== value)
      ) {
        return UNKNOWN;
      }
      return short ?? value;
    };
    this.imageFilters(dict, path, inline, get("Filter", "F"));
    for (const [id, key] of [
      [ALTERNATES, "Alternates"],
      [OPI, "OPI"],
      [INTERPOLATE, "Interpolate"],
    ]) {
      const value = get(key, id === INTERPOLATE ? "I" : null);
      if (
        id === ALTERNATES &&
        !absent(value) &&
        !(Array.isArray(value) && !value.length)
      ) {
        this.jpeg2000.unknown(
          path + "/Alternates",
          "Alternate image data could not be ruled out."
        );
      }
      const ok = absent(value) || (id === INTERPOLATE && value === false);
      this.check(
        id,
        value === UNKNOWN ? UNKNOWN : ok,
        path + "/" + key,
        id === INTERPOLATE
          ? "Image interpolation must be disabled."
          : "This image entry is prohibited."
      );
    }
    const intent = renderingIntentStatus(get("Intent"));
    if (intent !== "not-applicable") {
      this.host.note(
        INTENT,
        intent,
        path + "/Intent",
        "Rendering intent in an image dictionary."
      );
    }
    const mask = explicitMask || get("ImageMask", "IM");
    const bits = get("BitsPerComponent", "BPC");
    if (!absent(mask) && typeof mask !== "boolean") {
      this.unknown(path + "/ImageMask", [BITS, MASK_BITS]);
    } else {
      // ISO 32000-1 Table 89 also covers directly painted stencil masks.
      const ok =
        absent(bits) || (mask ? bits === 1 : [1, 2, 4, 8, 16].includes(bits));
      this.check(
        mask ? MASK_BITS : BITS,
        bits === UNKNOWN ? UNKNOWN : ok,
        path + "/BitsPerComponent",
        mask
          ? "A mask may specify only one bit per sample."
          : "Image component depth must be 1, 2, 4, 8 or 16 bits."
      );
    }
    if (inline) {
      return;
    }
    for (const key of ["Mask", "SMask"]) {
      const child = get(key);
      // A color-key mask is an array, not an image dictionary.
      if (
        absent(child) ||
        (key === "Mask" && Array.isArray(child)) ||
        (key === "SMask" && isName(child, "None"))
      ) {
        continue;
      }
      this.external(child, path + "/" + key, {
        explicitMask: key === "Mask",
        depth: depth + 1,
      });
    }
  }
}

export { PdfAXObjectInspection, XOBJECT_RULES };
