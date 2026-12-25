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
import {
  EXPLICIT_RESOURCES,
  PdfAResourceInspection,
} from "./pdfa_resource_inspection.js";
import { HEX_STRING_RULES, inspectPdfAHexString } from "./pdfa_raw_syntax.js";
import {
  PdfAXObjectInspection,
  XOBJECT_RULES,
} from "./pdfa_xobject_inspection.js";
import {
  readPdfAStreamBytes,
  resolvePdfAObject,
  UNREADABLE_PDF_A_OBJECT,
} from "./pdfa_object_inspection.js";
import { BaseStream } from "./base_stream.js";
import { EvaluatorPreprocessor } from "./evaluator.js";
import { GRAPHICS_STATE_RULES } from "./pdfa_graphics_state_inspection.js";
import { inspectPdfAInlineImageFilters } from "./pdfa_inline_image_inspection.js";
import { SCALAR_RULES } from "./pdfa_scalar_inspection.js";

const INLINE_FILTER = "6.1.10-1";
const GRAPHICS_STACK = "6.1.13-8";
const DEFINED_OPERATORS = "6.2.2-1";
const MAX_GRAPHICS_STACK = 28;
const TOKEN_RULES = [
  ...HEX_STRING_RULES,
  ...SCALAR_RULES,
  ...GRAPHICS_STATE_RULES,
  GRAPHICS_STACK,
  DEFINED_OPERATORS,
];
const STREAM_RULES = [...TOKEN_RULES, INLINE_FILTER];
const IDS = [...STREAM_RULES, EXPLICIT_RESOURCES, ...XOBJECT_RULES];
const RANK = { "not-applicable": 0, pass: 1, unknown: 2, fail: 3 };
const PAGE_TREE_PATH = /^\/Root$|\/(?:Pages|Kids)(?:\[\d+\])?$/;
const MAX_DEPTH = 64;
const MAX_VISITS = 32_768;
const MAX_CONTENT_BYTES = 4 * 1024 * 1024;
const TOTAL_CONTENT_BYTES = 16 * 1024 * 1024;
const MAX_TOKENS = 250_000;

const absent = value => value === undefined || value === null;

// Record only names from balanced marked-content sequences. The property
// array lives in the owner's resources, never in the content bytes. Commit
// the set only after tokenizing all parts, including inline image boundaries.
class AssociatedContent {
  depth = 0;

  complete = true;

  names = new Set();

  operator(operator, operands, split) {
    if (operator === "EMC") {
      this.depth--;
      if (split || operands.length || this.depth < 0) {
        this.complete = false;
      }
      return;
    }
    if (operator !== "BDC" && operator !== "BMC") {
      return;
    }
    this.depth++;
    const [tag, property] = operands;
    if (
      !(tag instanceof Name) ||
      operands.length !== (operator === "BDC" ? 2 : 1)
    ) {
      this.complete = false;
    } else if (isName(tag, "AF")) {
      if (property instanceof Name) {
        if (!split) {
          this.names.add(property.name);
        }
      } else {
        this.complete = false;
      }
    } else if (
      operator === "BDC" &&
      !(property instanceof Name) &&
      (!(property instanceof Dict) || property.has("AF"))
    ) {
      // An inline /AF dictionary is not a named association. In particular
      // do not interpret an indirect reference inside a content operand.
      this.complete = false;
    }
  }
}

class PdfAContentInspection {
  constructor(xref, usedForms, usedGlyphs, associatedContent) {
    this.xref = xref;
    this.associatedContent = associatedContent;
    this.usedForms = usedForms;
    this.usedGlyphs = usedGlyphs;
    this.xobjects = new PdfAXObjectInspection(this);
    this.resources = new PdfAResourceInspection(
      raw => this.resolve(raw),
      usedForms
    );
    this.checks = new Map();
    this.objects = new Set();
    this.streams = new Map();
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
    if (ids === IDS) {
      this.xobjects.jpeg2000.unknown(path, detail);
    }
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
      const rules = PAGE_TREE_PATH.test(path) ? IDS : STREAM_RULES;
      this.unknown(rules, path, "A document object could not be resolved.");
      return;
    }
    const object = value instanceof BaseStream ? value.dict : value;
    if (!(object instanceof Dict) && !Array.isArray(object)) {
      if (PAGE_TREE_PATH.test(path)) {
        this.xobjects.jpeg2000.unknown(
          path,
          "The document page tree is incomplete."
        );
      }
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
    if (
      (isName(type, "Catalog") && !dict.has("Pages")) ||
      (isName(type, "Pages") &&
        !Array.isArray(this.resolve(dict.getRaw("Kids")))) ||
      (dict.has("Contents") &&
        dict.has("Parent") &&
        absent(subtype) &&
        !isName(type, "Page") &&
        !isName(type, "Annot"))
    ) {
      this.xobjects.jpeg2000.unknown(
        path,
        "The document page tree is incomplete."
      );
    }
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
      // Some used Forms, notably graphics-state soft masks, have no Do.
      if (form && this.usedForms.has(dict.objId || value)) {
        this.xobjects.external(value, path);
      }
      this.content([value], path, {
        owner: dict,
        usageEstablished: this.usedForms.has(dict.objId || value),
      });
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
      const thumbnail = this.resolve(dict.getRaw("Thumb"));
      if (!absent(thumbnail)) {
        this.xobjects.thumbnail(thumbnail, path + "/Thumb");
      }
      const contents = this.resolve(dict.getRaw("Contents"));
      if (!absent(contents)) {
        this.content(
          Array.isArray(contents) ? contents : [contents],
          `${path}/Contents`,
          { owner: dict }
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
        this.streamDictionary(procs, `${path}/CharProcs`, dict);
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
          this.content([stream], location, {
            owner: stream.dict,
            usageEstablished: false,
          });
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

  streamDictionary(dict, path, font = null) {
    for (const [name, raw] of dict.getRawEntries()) {
      if (this.visits-- <= 0) {
        this.unknown(
          IDS,
          path,
          "The content object traversal limit was reached."
        );
        return;
      }
      this.content([raw], `${path}/${name.slice(0, 64)}`, { font });
    }
  }

  content(
    refs,
    path,
    { owner = null, usageEstablished = true, font = null } = {}
  ) {
    let operatorUseEstablished = usageEstablished && !font;
    let resourceScope = owner
      ? this.resources.scope(owner, usageEstablished)
      : null;
    const incomplete = detail => {
      this.unknown(STREAM_RULES, path, detail);
      this.xobjects.incomplete(resourceScope, path);
      if (resourceScope) {
        this.resources.note(resourceScope, "unknown", path, detail);
      } else if (usageEstablished && !font) {
        this.unknown([EXPLICIT_RESOURCES], path, detail);
      }
    };
    if (refs.length > MAX_VISITS || this.tokens <= 0) {
      incomplete("The content stream inspection limit was reached.");
      return;
    }
    const parts = [];
    let contentOwner = null;
    let length = 0;
    for (const raw of refs) {
      if (this.visits-- <= 0) {
        incomplete("The content stream inspection limit was reached.");
        return;
      }
      const stream = this.resolve(raw);
      if (!(stream instanceof BaseStream) || !(stream.dict instanceof Dict)) {
        incomplete("A PDF content stream could not be resolved.");
        return;
      }
      const identity = stream.dict.objId || stream;
      if (!owner && !font) {
        this.xobjects.external(stream, path, { appearance: true });
      }
      const resourceOwner = owner || font || stream.dict;
      const ownerIdentity = resourceOwner.objId || resourceOwner;
      contentOwner = ownerIdentity;
      if (!resourceScope) {
        const used = font
          ? this.usedGlyphs.get(ownerIdentity)?.has(identity)
          : usageEstablished;
        resourceScope = this.resources.scope(resourceOwner, used, !!font);
        operatorUseEstablished = used;
      }
      let streams;
      if (refs.length === 1) {
        streams = this.streams.get(ownerIdentity);
        if (streams?.has(identity)) {
          return;
        }
      }
      const allowance = Math.min(MAX_CONTENT_BYTES - length, this.bytes);
      const bytes = readPdfAStreamBytes(this.xref, stream, allowance);
      this.bytes -= bytes ? bytes.length : allowance;
      if (!bytes) {
        incomplete(
          "PDF content bytes could not be decoded within the inspection limits."
        );
        return;
      }
      if (refs.length === 1) {
        if (!streams) {
          this.streams.set(ownerIdentity, (streams = new Set()));
        }
        streams.add(identity);
      }
      this.counts.decodedContentStreams++;
      parts.push(bytes);
      length += bytes.length;
    }
    if (!length) {
      if (contentOwner && !font) {
        this.associatedContent.set(contentOwner, new Set());
      }
      return;
    }
    const data = parts.length === 1 ? parts[0] : new Uint8Array(length);
    const boundaries = parts.length > 1 ? [] : null;
    if (parts.length > 1) {
      let offset = 0;
      for (const bytes of parts) {
        if (offset) {
          boundaries.push(offset);
        }
        data.set(bytes, offset);
        offset += bytes.length;
      }
    }
    const tokenLocation = offset => `${path}, dekodiertes Byte ${offset}`;
    const noteToken = (id, status, offset, detail) =>
      this.note(id, status, tokenLocation(offset), detail);
    // Each content stream has its own graphics-state stack. The parts of a
    // page's /Contents array form one stream, including its q and Q operators.
    let depth = 0;
    const marked = font ? null : new AssociatedContent();
    const scanned = inspectPdfAInlineImageFilters(data, this.tokens, {
      boundaries,
      onHexString: token => inspectPdfAHexString(token, noteToken),
      onScalarFinding: noteToken,
      onInlineImage: (dict, offset) => {
        const location = tokenLocation(offset);
        this.resources.inlineImage(resourceScope, dict, location);
        this.xobjects.inline(resourceScope, dict, location);
      },
      onOperator: (operator, offset, operands, split) => {
        marked?.operator(operator, operands, split);
        // The non-null entries are the PDF 1.7 operators from Annex A.
        if (!EvaluatorPreprocessor.opMap[operator]) {
          // A010 exempts unreferenced named resources from 6.2.2 while
          // retaining the file-structure rules, including the q/Q limit.
          noteToken(
            DEFINED_OPERATORS,
            operatorUseEstablished ? "fail" : "unknown",
            offset,
            operatorUseEstablished
              ? `Undefined PDF content operator ${JSON.stringify(operator)}.`
              : `The use of a resource with operator ${JSON.stringify(operator)} could not be established.`
          );
        } else {
          this.resources.operator(
            resourceScope,
            operator,
            operands,
            tokenLocation(offset)
          );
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
      },
    });
    this.tokens -= scanned.tokens;
    if (scanned.complete && marked?.complete && !marked.depth) {
      this.associatedContent.set(contentOwner, marked.names);
    }
    this.counts.inlineImages += scanned.images;
    const { id, status, detail, offset } = scanned.finding;
    this.note(
      id,
      status,
      typeof offset === "number" ? `${path}, dekodiertes Byte ${offset}` : path,
      detail
    );
    if (!scanned.complete) {
      this.xobjects.incomplete(resourceScope, path);
      const incompleteDetail =
        "The content stream could not be fully tokenized.";
      this.unknown(TOKEN_RULES, path, incompleteDetail);
      this.resources.note(resourceScope, "unknown", path, incompleteDetail);
    }
  }

  async finish(readJpx) {
    const evidence = this.resources.finish();
    // A reference in an unused named resource does not establish a link
    // to actual page content. Resolve dependencies before using its names.
    for (const [owner, names] of this.associatedContent) {
      if (names.size && !this.resources.used.has(owner)) {
        this.associatedContent.delete(owner);
      }
    }
    this.resources.graphics.finish(this.resources, this.note.bind(this));
    this.xobjects.finish(this.resources);
    if (evidence) {
      this.note(
        evidence.id,
        evidence.status,
        evidence.location,
        evidence.detail
      );
    }
    return {
      checks: [
        ...IDS.map(
          id =>
            this.checks.get(id) ?? {
              id,
              status: "not-applicable",
              location: "",
            }
        ),
        ...(await this.xobjects.jpeg2000.inspect(readJpx)),
      ],
      counts: this.counts,
    };
  }
}

function inspectPdfAContent(
  xref,
  trusted,
  usedForms = new Set(),
  usedGlyphs = new Map(),
  resourceDefaults = [],
  readJpx,
  associatedContent = new Map()
) {
  const inspection = new PdfAContentInspection(
    xref,
    usedForms,
    usedGlyphs,
    associatedContent
  );
  if (trusted && !xref.encrypt) {
    inspection.visit(xref.trailer.getRaw("Root"), "/Root", 0);
  } else {
    inspection.unknown(
      IDS,
      "/Root",
      "The effective document content could not be established."
    );
  }
  for (const { id, status, location, detail } of resourceDefaults) {
    inspection.note(id, status, location, detail);
  }
  return inspection.finish(readJpx);
}

export { inspectPdfAContent };
