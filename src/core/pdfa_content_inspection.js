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

import { Dict, isName, Ref } from "./primitives.js";
import { HEX_STRING_RULES, inspectPdfAHexString } from "./pdfa_raw_syntax.js";
import {
  readPdfAStreamBytes,
  resolvePdfAObject,
  UNREADABLE_PDF_A_OBJECT,
} from "./pdfa_object_inspection.js";
import { BaseStream } from "./base_stream.js";
import { EvaluatorPreprocessor } from "./evaluator.js";
import { inspectPdfAInlineImageFilters } from "./pdfa_inline_image_inspection.js";
import { SCALAR_RULES } from "./pdfa_scalar_inspection.js";

const INLINE_FILTER = "6.1.10-1";
const GRAPHICS_STACK = "6.1.13-8";
const DEFINED_OPERATORS = "6.2.2-1";
const MAX_GRAPHICS_STACK = 28;
const TOKEN_RULES = [
  ...HEX_STRING_RULES,
  ...SCALAR_RULES,
  GRAPHICS_STACK,
  DEFINED_OPERATORS,
];
const IDS = [...TOKEN_RULES, INLINE_FILTER];
const RANK = { "not-applicable": 0, pass: 1, unknown: 2, fail: 3 };
const MAX_DEPTH = 64;
const MAX_VISITS = 32_768;
const MAX_CONTENT_BYTES = 4 * 1024 * 1024;
const TOTAL_CONTENT_BYTES = 16 * 1024 * 1024;
const MAX_TOKENS = 250_000;

const absent = value => value === undefined || value === null;

class PdfAContentInspection {
  constructor(xref, usedForms) {
    this.xref = xref;
    this.usedForms = usedForms;
    this.checks = new Map();
    this.objects = new Set();
    this.streams = new Set();
    this.patternResources = new Set();
    this.visits = MAX_VISITS;
    this.tokens = MAX_TOKENS;
    this.bytes = TOTAL_CONTENT_BYTES;
    this.counts = { decodedContentStreams: 0, inlineImages: 0 };
  }

  note(id, status, location, detail) {
    const previous = this.checks.get(id);
    if (!previous || RANK[status] > RANK[previous.status]) {
      this.checks.set(id, { id, status, location, detail });
    }
  }

  unknown(ids, path, detail) {
    for (const id of ids) {
      this.note(id, "unknown", path, detail);
    }
  }

  resolve(raw) {
    return resolvePdfAObject(this.xref, raw);
  }

  visit(raw, path, depth) {
    if (this.visits-- <= 0 || depth > MAX_DEPTH) {
      this.unknown(
        IDS,
        path,
        "The content object traversal limit was reached."
      );
      return;
    }
    if (raw instanceof Ref && this.objects.has(raw)) {
      return;
    }
    const value = this.resolve(raw);
    if (value === UNREADABLE_PDF_A_OBJECT) {
      this.unknown(IDS, path, "A document object could not be resolved.");
      return;
    }
    const object = value instanceof BaseStream ? value.dict : value;
    if (!(object instanceof Dict) && !Array.isArray(object)) {
      return;
    }
    const identity = raw instanceof Ref ? raw : object;
    if (this.objects.has(identity)) {
      return;
    }
    this.objects.add(identity);
    const location =
      raw instanceof Ref && depth > 0 ? `Objekt ${raw.num} ${raw.gen} R` : path;

    if (object instanceof Dict) {
      this.dictionary(object, value, location);
    }
    const entries = Array.isArray(object)
      ? object.entries()
      : object.getRawEntries();
    for (const [key, entry] of entries) {
      if (this.visits <= 0) {
        this.unknown(
          IDS,
          location,
          "The content object traversal limit was reached."
        );
        break;
      }
      // The trailer's content graph contains metadata and arbitrary binary
      // streams. Follow their dictionaries, and lex only known content roles.
      const part =
        typeof key === "string" ? `/${key.slice(0, 64)}` : `[${key}]`;
      this.visit(entry, location + part, depth + 1);
    }
  }

  dictionary(dict, value, path) {
    const type = this.resolve(dict.getRaw("Type"));
    const subtype = this.resolve(dict.getRaw("Subtype"));
    const form =
      value instanceof BaseStream &&
      isName(subtype, "Form") &&
      (absent(type) || isName(type, "XObject"));
    const tiling =
      value instanceof BaseStream &&
      isName(type, "Pattern") &&
      absent(subtype) &&
      this.resolve(dict.getRaw("PatternType")) === 1;
    if (form || tiling) {
      this.content([value], path, this.usedForms.has(dict.objId || value));
    }
    if (
      form ||
      tiling ||
      isName(type, "Page") ||
      isName(type, "Pages") ||
      isName(subtype, "Type3")
    ) {
      this.patterns(dict, path, 0);
    }
    if (isName(type, "Page")) {
      const contents = this.resolve(dict.getRaw("Contents"));
      if (!absent(contents)) {
        this.content(
          Array.isArray(contents) ? contents : [contents],
          `${path}/Contents`
        );
      }
      const annotations = this.resolve(dict.getRaw("Annots"));
      if (!absent(annotations)) {
        if (!Array.isArray(annotations) || annotations.length > MAX_VISITS) {
          this.unknown(
            IDS,
            `${path}/Annots`,
            "The page annotations could not be inspected."
          );
        } else {
          for (let i = 0; i < annotations.length; i++) {
            if (this.visits-- <= 0) {
              this.unknown(
                IDS,
                `${path}/Annots`,
                "The annotation inspection reached its limit."
              );
              break;
            }
            this.annotation(
              this.resolve(annotations[i]),
              `${path}/Annots[${i}]`
            );
          }
        }
      }
    } else if (isName(subtype, "Type3")) {
      const procs = this.resolve(dict.getRaw("CharProcs"));
      if (procs instanceof Dict) {
        this.streamDictionary(procs, `${path}/CharProcs`, false);
      } else {
        this.unknown(
          IDS,
          `${path}/CharProcs`,
          "The Type 3 glyph procedures could not be inspected."
        );
      }
    }
  }

  patterns(owner, path, depth) {
    const resources = this.resolve(owner.getRaw("Resources"));
    if (!(resources instanceof Dict) || this.patternResources.has(resources)) {
      return;
    }
    this.patternResources.add(resources);
    const patterns = this.resolve(resources.getRaw("Pattern"));
    if (absent(patterns)) {
      return;
    }
    if (!(patterns instanceof Dict) || depth > MAX_DEPTH) {
      this.unknown(
        IDS,
        `${path}/Resources/Pattern`,
        "The pattern resources could not be inspected."
      );
      return;
    }
    for (const [name, raw] of patterns.getRawEntries()) {
      const location = `${path}/Resources/Pattern/${name.slice(0, 64)}`;
      if (this.visits-- <= 0) {
        this.unknown(
          IDS,
          location,
          "The pattern resource inspection reached its limit."
        );
        return;
      }
      const stream = this.resolve(raw);
      if (
        stream instanceof BaseStream &&
        stream.dict instanceof Dict &&
        this.resolve(stream.dict.getRaw("PatternType")) === 1 &&
        absent(this.resolve(stream.dict.getRaw("Subtype")))
      ) {
        const type = this.resolve(stream.dict.getRaw("Type"));
        if (absent(type) || isName(type, "Pattern")) {
          this.content([stream], location, false);
          this.patterns(stream.dict, location, depth + 1);
        }
      }
    }
  }

  annotation(dict, path) {
    if (!(dict instanceof Dict)) {
      this.unknown(IDS, path, "The annotation object could not be inspected.");
      return;
    }
    const ap = this.resolve(dict.getRaw("AP"));
    if (absent(ap)) {
      return;
    }
    if (!(ap instanceof Dict)) {
      this.unknown(
        IDS,
        `${path}/AP`,
        "The annotation appearances could not be inspected."
      );
      return;
    }
    for (const key of ["N", "R", "D"]) {
      const value = this.resolve(ap.getRaw(key));
      if (absent(value)) {
        continue;
      }
      const location = `${path}/AP/${key}`;
      if (value instanceof Dict) {
        this.streamDictionary(value, location);
      } else {
        this.content([value], location);
      }
    }
  }

  streamDictionary(dict, path, usageEstablished = true) {
    for (const [name, raw] of dict.getRawEntries()) {
      if (this.visits-- <= 0) {
        this.unknown(
          IDS,
          path,
          "The content object traversal limit was reached."
        );
        return;
      }
      this.content([raw], `${path}/${name.slice(0, 64)}`, usageEstablished);
    }
  }

  content(refs, path, usageEstablished = true) {
    if (refs.length > MAX_VISITS || this.tokens <= 0) {
      this.unknown(
        IDS,
        path,
        "The content stream inspection limit was reached."
      );
      return;
    }
    const parts = [];
    let length = 0;
    for (const raw of refs) {
      if (this.visits-- <= 0) {
        this.unknown(
          IDS,
          path,
          "The content stream inspection limit was reached."
        );
        return;
      }
      const stream = this.resolve(raw);
      if (!(stream instanceof BaseStream) || !(stream.dict instanceof Dict)) {
        this.unknown(IDS, path, "A PDF content stream could not be resolved.");
        return;
      }
      const identity = stream.dict.objId || stream;
      if (refs.length === 1 && this.streams.has(identity)) {
        return;
      }
      const allowance = Math.min(MAX_CONTENT_BYTES - length, this.bytes);
      const bytes = readPdfAStreamBytes(this.xref, stream, allowance);
      this.bytes -= bytes ? bytes.length : allowance;
      if (!bytes) {
        this.unknown(
          IDS,
          path,
          "PDF content bytes could not be decoded within the inspection limits."
        );
        return;
      }
      if (refs.length === 1) {
        this.streams.add(identity);
      }
      this.counts.decodedContentStreams++;
      parts.push(bytes);
      length += bytes.length;
    }
    if (!length) {
      return;
    }
    const data = parts.length === 1 ? parts[0] : new Uint8Array(length);
    if (parts.length > 1) {
      let offset = 0;
      for (const bytes of parts) {
        data.set(bytes, offset);
        offset += bytes.length;
      }
    }
    const noteToken = (id, status, offset, detail) => {
      this.note(id, status, `${path}, dekodiertes Byte ${offset}`, detail);
    };
    // Each content stream has its own graphics-state stack. The parts of a
    // page's /Contents array form one stream, including its q and Q operators.
    let depth = 0;
    const scanned = inspectPdfAInlineImageFilters(
      data,
      this.tokens,
      token => inspectPdfAHexString(token, noteToken),
      noteToken,
      (operator, offset) => {
        // The non-null entries are the PDF 1.7 operators from Annex A.
        if (!EvaluatorPreprocessor.opMap[operator]) {
          // A010 exempts unreferenced named resources from 6.2.2 while
          // retaining the file-structure rules, including the q/Q limit.
          noteToken(
            DEFINED_OPERATORS,
            usageEstablished ? "fail" : "unknown",
            offset,
            usageEstablished
              ? `Undefined PDF content operator ${JSON.stringify(operator)}.`
              : `The use of a resource with operator ${JSON.stringify(operator)} could not be established.`
          );
        } else {
          noteToken(
            DEFINED_OPERATORS,
            "pass",
            offset,
            "Defined PDF content operator."
          );
        }
        if (operator === "q") {
          depth++;
          noteToken(
            GRAPHICS_STACK,
            depth > MAX_GRAPHICS_STACK ? "fail" : "pass",
            offset,
            `Graphics-state save at depth ${depth}; the maximum is ${MAX_GRAPHICS_STACK}.`
          );
        } else if (operator === "Q") {
          depth = Math.max(0, depth - 1);
        }
      }
    );
    this.tokens -= scanned.tokens;
    this.counts.inlineImages += scanned.images;
    const { id, status, detail, offset } = scanned.finding;
    this.note(
      id,
      status,
      typeof offset === "number" ? `${path}, dekodiertes Byte ${offset}` : path,
      detail
    );
    if (!scanned.complete) {
      this.unknown(
        TOKEN_RULES,
        path,
        "The content stream could not be fully tokenized."
      );
    }
  }

  finish() {
    return {
      checks: IDS.map(
        id =>
          this.checks.get(id) ?? { id, status: "not-applicable", location: "" }
      ),
      counts: this.counts,
    };
  }
}

function inspectPdfAContent(xref, trusted, usedForms = new Set()) {
  const inspection = new PdfAContentInspection(xref, usedForms);
  if (trusted && !xref.encrypt) {
    inspection.visit(xref.trailer.getRaw("Root"), "/Root", 0);
  } else {
    inspection.unknown(
      IDS,
      "/Root",
      "The effective document content could not be established."
    );
  }
  return inspection.finish();
}

export { inspectPdfAContent };
