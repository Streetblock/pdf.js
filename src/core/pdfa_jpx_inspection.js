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

import { Dict, Name } from "./primitives.js";
import { BaseStream } from "./base_stream.js";
import { checkJpxPdfA } from "../../packages/pdfa-validator/index.js";
import { PdfARuleApplicability } from "./pdfa_rule_applicability.js";
import { UNREADABLE_PDF_A_OBJECT as UNKNOWN } from "./pdfa_object_inspection.js";

const RULES = ["6.2.8.3-1", "6.2.8.3-2", "6.2.8.3-3", "6.2.8.3-4", "6.2.8.3-5"];
const RANK = { pass: 1, unknown: 2, fail: 3 };
const DEVICES = new Set(["DeviceGray", "DeviceRGB", "DeviceCMYK"]);
const FAMILIES = new Map([
  ["CalGray", 2],
  ["CalRGB", 2],
  ["Lab", 2],
  ["ICCBased", 2],
  ["Indexed", 4],
  ["Separation", 4],
  ["DeviceN", 4],
]);

// A PDF colour space overrides the JP2 colour specification for rules 2–4.
// Its validity is checked separately. Do not equate an unreadable reference
// or a malformed declaration with an absent entry.
function hasColorSpace(host, dict) {
  const value = host.resolve(dict.getRaw("ColorSpace"));
  if (value === undefined || value === null) {
    return false;
  }
  if (value instanceof Name) {
    return DEVICES.has(value.name) ? true : null;
  }
  if (!Array.isArray(value) || !value.length || value.length > 5) {
    return null;
  }
  const family = host.resolve(value[0]);
  const size = family instanceof Name && FAMILIES.get(family.name);
  if (
    !size ||
    (value.length !== size &&
      !(family.name === "DeviceN" && value.length === 5))
  ) {
    return null;
  }
  const entries = value.slice(1).map(entry => host.resolve(entry));
  if (entries.some(v => v === UNKNOWN || v === null || v === undefined)) {
    return null;
  }
  const [first, second, third, fourth] = entries;
  switch (family.name) {
    case "ICCBased":
      return first instanceof BaseStream || null;
    case "Indexed":
      return (
        ((first instanceof Name || Array.isArray(first)) &&
          Number.isInteger(second) &&
          second >= 0 &&
          second <= 255 &&
          (typeof third === "string" || third instanceof BaseStream)) ||
        null
      );
    case "Separation":
    case "DeviceN":
      return (
        ((family.name === "Separation"
          ? first instanceof Name
          : Array.isArray(first) && first.length > 0) &&
          (second instanceof Name || Array.isArray(second)) &&
          (third instanceof Dict || third instanceof BaseStream) &&
          (fourth === undefined || fourth instanceof Dict)) ||
        null
      );
    default:
      return first instanceof Dict || null;
  }
}

// The resource walk establishes use (including Forms, masks and thumbnails).
// Wait until it is complete before reading any image data. Read each used
// object once and preserve each rule's strongest evidence independently.
class PdfAJpxInspection extends PdfARuleApplicability {
  constructor(host) {
    super(RULES, "No JPEG 2000 image was found in the inspected content.");
    this.host = host;
    this.images = new Map();
  }

  image(location, source) {
    this.present(location, "The image declares JPXDecode.");
    if (!source) {
      this.unknown(location, "The inline JPX data cannot be established.");
      return;
    }
    const key = source.dict.objId || source;
    if (!this.images.has(key)) {
      this.images.set(key, { location, source });
    }
  }

  async inspect(readJpx) {
    if (!this.occurrence) {
      return this.checks();
    }
    const results = new Map();
    function note(id, status, location, detail) {
      if (RANK[status] > (RANK[results.get(id)?.status] ?? 0)) {
        results.set(id, {
          id,
          status,
          location,
          detail,
          applicability: "applicable",
        });
      }
    }
    for (const { location, source } of this.images.values()) {
      const bytes = await readJpx(source);
      if (!bytes) {
        this.unknown(
          location,
          "Original JPEG 2000 bytes unavailable within the filter and byte limits."
        );
        continue;
      }
      const findings = checkJpxPdfA(bytes, {
        hasColorSpace: hasColorSpace(this.host, source.dict),
      });
      for (const { id, status, detail } of findings) {
        note(id, status, location, detail);
      }
    }
    if (this.incomplete) {
      const { location, detail } = this.incomplete;
      for (const id of RULES) {
        note(id, "unknown", location, detail);
      }
    }
    return this.checks().map(finding => results.get(finding.id) ?? finding);
  }
}

export { PdfAJpxInspection };
