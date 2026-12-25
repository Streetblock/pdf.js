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

import { CIRCULAR_REF, Dict, isName, Name, Ref } from "./primitives.js";
import { BaseStream } from "./base_stream.js";
import { checkSignatureContents } from "../../packages/pdfa-validator/index.js";
import { checkSignatureRange } from "./pdfa_signature_range.js";
import { inspectPdfAOptionalContentGroups } from "./pdfa_object_inspection.js";
import { MissingDataException } from "./core_utils.js";
import { PdfARuleApplicability } from "./pdfa_rule_applicability.js";
import { stringToBytes } from "../shared/util.js";
import { stringToPDFString } from "./string_utils.js";

const MAX_DEPTH = 48;
const MAX_VISITS = 16_384;
const UNREADABLE = Symbol("unreadable");
const RANK = { "not-applicable": 0, pass: 1, unknown: 2, fail: 3 };
const DOCUMENT_METADATA = "6.6.2.1-1";
const PERMISSIONS = "6.1.12-1";
const SIGNATURE_REFERENCES = "6.1.12-2";
const SIGNATURE_RULES = ["6.4.3-1", "6.4.3-2", "6.4.3-3"];
const SIGNATURE_HEX = "PDF-SIGNATURE-HEX";
const NON_SIGNATURE_TYPES = new Set(["Btn", "Tx", "Ch"]);
const PAGE_BOX_SIZE = "6.1.13-11";
const MIN_PAGE_EXTENT = 3;
const MAX_PAGE_EXTENT = 14400;

const ACTION_RULES = ["6.5.1-1", "6.5.1-2"];
const ALTERNATE_PRESENTATIONS = "6.10-1";
const PRESENTATION_STEPS = "6.10-2";
const DOCUMENT_REQUIREMENTS = "6.11-1";
const BUTTON_APPEARANCE = "6.3.3-3";
const STREAM_APPEARANCE = "6.3.3-4";
const APPEARANCE_TYPES = [BUTTON_APPEARANCE, STREAM_APPEARANCE];
const NEED_APPEARANCES = "6.4.1-3";
const XFA = "6.4.2-1";
const NEEDS_RENDERING = "6.4.2-2";
const FORM_FIELD_RULES = [
  SIGNATURE_RULES,
  "6.4.1-1",
  "6.4.1-2",
  ...APPEARANCE_TYPES,
  ...ACTION_RULES,
];
const ANNOTATION_RULES = [
  SIGNATURE_RULES,
  "PDF-ANNOTATION",
  "6.3.1-1",
  "6.3.2-1",
  "6.3.2-2",
  "6.3.3-1",
  "6.3.3-2",
  ...APPEARANCE_TYPES,
  "6.4.1-1",
];
const PAGE_RULES = [
  "PDF-PAGE-TREE",
  PAGE_BOX_SIZE,
  "6.5.2-2",
  PRESENTATION_STEPS,
  ...ANNOTATION_RULES,
  ...ACTION_RULES,
];
const OPTIONAL_CONTENT_ORDER = "6.9-3";
const OPTIONAL_CONTENT_RULES = [
  "6.9-1",
  "6.9-2",
  OPTIONAL_CONTENT_ORDER,
  "6.9-4",
];
const ALL_RULES = [
  "PDF-CATALOG",
  PERMISSIONS,
  SIGNATURE_REFERENCES,
  DOCUMENT_METADATA,
  "6.5.2-1",
  "6.4.1-2",
  NEED_APPEARANCES,
  XFA,
  NEEDS_RENDERING,
  ALTERNATE_PRESENTATIONS,
  DOCUMENT_REQUIREMENTS,
  ...OPTIONAL_CONTENT_RULES,
  ...PAGE_RULES,
];

// ISO 19005-3:2012 §§ 6.3.1, 6.5.1. See the veraPDF A/B/U profiles for
// the corresponding rule identifiers.
const ANNOTATIONS = new Set([
  "Text",
  "Link",
  "FreeText",
  "Line",
  "Square",
  "Circle",
  "Polygon",
  "PolyLine",
  "Highlight",
  "Underline",
  "Squiggly",
  "StrikeOut",
  "Stamp",
  "Caret",
  "Ink",
  "Popup",
  "FileAttachment",
  "Widget",
  "PrinterMark",
  "TrapNet",
  "Watermark",
  "Redact",
]);
const ACTIONS = new Set([
  "GoTo",
  "GoToR",
  "GoToE",
  "Thread",
  "URI",
  "Named",
  "SubmitForm",
]);
const NAMED_ACTIONS = new Set([
  "NextPage",
  "PrevPage",
  "FirstPage",
  "LastPage",
]);
const DESTINATIONS = new Set([
  "XYZ",
  "Fit",
  "FitH",
  "FitV",
  "FitR",
  "FitB",
  "FitBH",
  "FitBV",
]);

function referenceLocation(path, value) {
  return value instanceof Ref ? `${path} (${value.num} ${value.gen} R)` : path;
}

function isAbsent(value) {
  return value === undefined || value === null;
}

function sameReference(left, right) {
  return (
    left instanceof Ref &&
    right instanceof Ref &&
    left.num === right.num &&
    left.gen === right.gen
  );
}

function extentInRange(first, second) {
  if (Number.isSafeInteger(first) && Number.isSafeInteger(second)) {
    const extent = Math.abs(first - second);
    return extent >= MIN_PAGE_EXTENT && extent <= MAX_PAGE_EXTENT;
  }
  // Use the decimal values produced by the parser to avoid cancellation
  // at a limit, e.g. a width of 4.1 - 1.1 in default user space units.
  const coordinates = [first, second].map(value => {
    const [significand, exponent = "0"] = value.toString().split("e");
    const [integer, fraction = ""] = significand.split(".");
    return {
      digits: BigInt(integer + fraction),
      exponent: Number(exponent) - fraction.length,
    };
  });
  const commonExponent = Math.min(0, ...coordinates.map(p => p.exponent));
  const [a, b] = coordinates.map(
    p => p.digits * 10n ** BigInt(p.exponent - commonExponent)
  );
  const extent = a > b ? a - b : b - a;
  const scale = 10n ** BigInt(-commonExponent);
  return (
    extent >= BigInt(MIN_PAGE_EXTENT) * scale &&
    extent <= BigInt(MAX_PAGE_EXTENT) * scale
  );
}

class PdfADocumentInspection {
  constructor(xref) {
    this.xref = xref;
    this.visits = 0;
    this.checks = new Map();
    this.pageNodes = new Set();
    this.annotations = new Set();
    this.actions = new Set();
    this.nameNodes = new Set();
    this.outlineItems = new Set();
    this.formFields = new Set();
    this.signatureWidgets = new Map();
    this.permissionSignatures = new Map();
    this.fieldSignatures = new Set();
    this.signatureBudget = {};
    this.signatureScope = new PdfARuleApplicability(
      [...SIGNATURE_RULES, SIGNATURE_HEX],
      "No signature field with a signature dictionary was found."
    );
    this.docMDP = false;
    this.signatures = new Set();
    this.counts = {
      pageTreeNodes: 0,
      pages: 0,
      annotations: 0,
      actions: 0,
      nameTreeNodes: 0,
      outlineItems: 0,
      formFields: 0,
    };
  }

  note(id, status, location, detail) {
    const previous = this.checks.get(id);
    if (!previous || RANK[status] > RANK[previous.status]) {
      this.checks.set(id, { id, status, location, detail });
    }
  }

  check(id, condition, location, failure) {
    this.note(
      id,
      condition ? "pass" : "fail",
      location,
      condition ? "Requirement checked." : failure
    );
  }

  unknown(ids, location, detail) {
    for (const id of ids) {
      if (id === SIGNATURE_RULES) {
        this.signatureScope.unknown(location, detail);
        continue;
      }
      this.note(id, "unknown", location, detail);
    }
  }

  take(ids, location, depth) {
    if (this.visits < MAX_VISITS) {
      this.visits++;
      if (depth <= MAX_DEPTH) {
        return true;
      }
    }
    this.unknown(ids, location, "Document object traversal limit exceeded.");
    return false;
  }

  resolve(raw, allowNull = false) {
    if (!(raw instanceof Ref)) {
      return raw;
    }
    try {
      const entry = this.xref.getEntry(raw.num);
      if (!entry || (entry.uncompressed ? entry.gen : 0) !== raw.gen) {
        return UNREADABLE;
      }
      const value = this.xref.fetch(raw);
      return value === undefined ||
        (!allowNull && value === null) ||
        value === CIRCULAR_REF
        ? UNREADABLE
        : value;
    } catch (error) {
      if (error instanceof MissingDataException) {
        throw error;
      }
      return UNREADABLE;
    }
  }

  inspect(raw) {
    const path = referenceLocation("/Root", raw);
    const catalog = this.resolve(raw);
    if (catalog === UNREADABLE) {
      this.unknown(ALL_RULES, path, "Catalog reference could not be resolved.");
      return;
    }
    if (!(catalog instanceof Dict)) {
      this.check(
        "PDF-CATALOG",
        false,
        path,
        "Trailer /Root is not a catalog dictionary."
      );
      this.unknown(ALL_RULES, path, "No catalog dictionary to inspect.");
      return;
    }
    this.check(
      "PDF-CATALOG",
      raw instanceof Ref,
      path,
      "Trailer /Root is not an indirect reference."
    );
    this.requireName("PDF-CATALOG", catalog, "Type", "Catalog", path);
    this.permissions(catalog, path);
    this.documentMetadata(catalog, path);
    const pages = catalog.getRaw("Pages");
    this.check(
      "PDF-CATALOG",
      pages instanceof Ref,
      `${path}/Pages`,
      "Catalog /Pages is not an indirect reference."
    );
    const pagesDict = this.resolve(pages);
    if (pagesDict === UNREADABLE) {
      this.unknown(
        ["PDF-CATALOG", ...PAGE_RULES],
        `${path}/Pages`,
        "Catalog /Pages reference could not be resolved."
      );
    } else if (!(pagesDict instanceof Dict)) {
      this.check(
        "PDF-CATALOG",
        false,
        `${path}/Pages`,
        "Catalog /Pages does not resolve to a dictionary."
      );
      this.unknown(PAGE_RULES, `${path}/Pages`, "No page tree to inspect.");
    } else {
      this.requireName(
        "PDF-CATALOG",
        pagesDict,
        "Type",
        "Pages",
        `${path}/Pages`
      );
      this.pageNode(pages, null, `${path}/Pages`, 0);
    }
    this.forbidActions("6.5.2-1", catalog, ["AA"], path);
    this.forbidEntry(DOCUMENT_REQUIREMENTS, catalog, "Requirements", path);
    this.forbidEntry(NEEDS_RENDERING, catalog, "NeedsRendering", path);
    this.additionalActions(catalog, path);
    const open = catalog.getRaw("OpenAction");
    if (!isAbsent(open)) {
      const value = this.resolve(open);
      // A destination array is an alternative to an action dictionary.
      const destType = Array.isArray(value) && this.resolve(value[1]);
      if (!(destType instanceof Name && DESTINATIONS.has(destType.name))) {
        this.action(open, `${path}/OpenAction`);
      }
    }
    this.catalogNames(catalog.getRaw("Names"), `${path}/Names`);
    this.outlines(catalog.getRaw("Outlines"), `${path}/Outlines`);
    this.acroForm(catalog.getRaw("AcroForm"), `${path}/AcroForm`);
    for (const [signature, location] of this.permissionSignatures) {
      if (!this.fieldSignatures.has(signature)) {
        this.signatureScope.unknown(
          location,
          "A permission signature could not be confirmed in the field tree."
        );
      }
    }
    for (const [widget, location] of this.signatureWidgets) {
      if (!this.formFields.has(widget)) {
        this.signatureScope.unknown(
          location,
          "A possible signature widget is missing from the field tree."
        );
        break;
      }
    }
    this.optionalContent(
      catalog.getRaw("OCProperties"),
      `${path}/OCProperties`
    );
  }

  permissions(catalog, path) {
    const raw = catalog.getRaw("Perms");
    const perms = this.resolve(raw, true);
    if (isAbsent(perms)) {
      return;
    }
    path = referenceLocation(`${path}/Perms`, raw);
    if (!(perms instanceof Dict)) {
      this.unknown(
        [PERMISSIONS, SIGNATURE_REFERENCES, SIGNATURE_RULES],
        path,
        "The permissions dictionary could not be read."
      );
      return;
    }
    this.note(
      PERMISSIONS,
      "pass",
      path,
      "Only permitted keys in the permissions dictionary."
    );
    for (const [key] of perms.getRawEntries()) {
      if (!this.take([PERMISSIONS], path, 0)) {
        break;
      }
      if (key !== "UR3" && key !== "DocMDP") {
        this.forbidEntry(PERMISSIONS, perms, key, path);
      }
    }
    // ISO 19005-3, 6.4.3 requires even certification and usage rights
    // signatures to be specified through signature fields. A permission
    // alone cannot establish that link, nor may we assert absence.
    for (const key of ["DocMDP", "UR3", "UR"]) {
      const value = perms.getRaw(key);
      const signature = this.resolve(value, true);
      if (!isAbsent(signature)) {
        this.permissionSignatures.set(
          signature,
          referenceLocation(`${path}/${key}`, value)
        );
      }
    }
    const mdp = this.resolve(perms.getRaw("DocMDP"), true);
    if (isAbsent(mdp)) {
      return;
    }
    if (!(mdp instanceof Dict)) {
      this.unknown(
        [SIGNATURE_REFERENCES],
        path + "/DocMDP",
        "The certification signature could not be read."
      );
      return;
    }
    this.docMDP = true;
    this.signatureReferences(perms.getRaw("DocMDP"), path + "/DocMDP");
    this.signatureReferences(perms.getRaw("UR3"), path + "/UR3");
  }

  // Inspect the signature reference dictionaries, never the signed payload.
  // The condition is document-wide, including additional signature fields.
  signatureReferences(raw, path) {
    const signature = this.resolve(raw, true);
    if (isAbsent(signature) || this.signatures.has(signature)) {
      return;
    }
    const rules = [SIGNATURE_REFERENCES];
    path = referenceLocation(path, raw);
    if (!(signature instanceof Dict)) {
      this.unknown(rules, path, "Unreadable signature dictionary.");
      return;
    }
    this.signatures.add(signature);
    const references = this.resolve(signature.getRaw("Reference"), true);
    if (isAbsent(references)) {
      return;
    }
    if (!Array.isArray(references)) {
      this.unknown(
        rules,
        path + "/Reference",
        "Unreadable signature reference array."
      );
      return;
    }
    for (const [index, item] of references.entries()) {
      const location = referenceLocation(`${path}/Reference[${index}]`, item);
      if (!this.take(rules, location, 0)) {
        return;
      }
      const dict = this.resolve(item);
      if (!(dict instanceof Dict)) {
        this.unknown(
          rules,
          location,
          "Unreadable signature reference dictionary."
        );
        continue;
      }
      for (const key of ["DigestLocation", "DigestMethod", "DigestValue"]) {
        this.forbidEntry(SIGNATURE_REFERENCES, dict, key, location);
      }
    }
  }

  documentMetadata(catalog, path) {
    const raw = catalog.getRaw("Metadata");
    const location = referenceLocation(`${path}/Metadata`, raw);
    const stream = this.resolve(raw, true);
    if (stream === UNREADABLE) {
      this.unknown(
        [DOCUMENT_METADATA],
        location,
        "Document metadata stream reference could not be resolved."
      );
    } else if (stream instanceof BaseStream && stream.dict instanceof Dict) {
      this.requireName(
        DOCUMENT_METADATA,
        stream.dict,
        "Type",
        "Metadata",
        location
      );
      this.requireName(
        DOCUMENT_METADATA,
        stream.dict,
        "Subtype",
        "XML",
        location
      );
    } else {
      this.check(
        DOCUMENT_METADATA,
        false,
        location,
        "Catalog /Metadata must refer to the document metadata stream."
      );
    }
  }

  requireName(id, dict, key, expected, path) {
    const value = this.resolve(dict.getRaw(key));
    const location = `${path}/${key}`;
    if (value === UNREADABLE) {
      this.unknown(
        [id],
        location,
        "Required name reference could not be resolved."
      );
    } else {
      this.check(
        id,
        isName(value, expected),
        location,
        `Expected /${expected}.`
      );
    }
  }

  forbidEntry(id, dict, key, path) {
    const raw = dict.getRaw(key);
    const value = this.resolve(raw, true);
    const location = referenceLocation(`${path}/${key}`, raw);
    if (value === UNREADABLE) {
      this.unknown([id], location, "Entry value could not be resolved.");
    } else {
      this.check(
        id,
        isAbsent(value),
        location,
        `PDF/A-3 prohibits /${key} here.`
      );
    }
    return value;
  }

  pageNode(raw, parent, path, depth, inheritedBoxes = {}) {
    path = referenceLocation(path, raw);
    if (!this.take(PAGE_RULES, path, depth)) {
      return null;
    }
    const dict = this.resolve(raw);
    if (dict === UNREADABLE) {
      this.unknown(
        PAGE_RULES,
        path,
        "Page tree reference could not be resolved."
      );
      return null;
    }
    if (!(dict instanceof Dict) || this.pageNodes.has(dict)) {
      this.check(
        "PDF-PAGE-TREE",
        false,
        path,
        "Page tree contains a non-dictionary, cycle or shared child."
      );
      this.unknown(
        PAGE_RULES,
        path,
        "The full page tree cannot be established."
      );
      return null;
    }
    this.pageNodes.add(dict);
    this.counts.pageTreeNodes++;
    const parentRef = dict.getRaw("Parent");
    const parentMatches = isAbsent(parent)
      ? isAbsent(parentRef)
      : sameReference(parentRef, parent);
    this.check(
      "PDF-PAGE-TREE",
      parentMatches,
      `${path}/Parent`,
      "Page tree /Parent does not match its containing node."
    );
    const type = this.resolve(dict.getRaw("Type"));
    const leaf = !isAbsent(parent) && isName(type, "Page");
    if (!leaf && !isName(type, "Pages")) {
      if (type !== UNREADABLE) {
        this.check(
          "PDF-PAGE-TREE",
          false,
          `${path}/Type`,
          "Unexpected page tree node type."
        );
      }
      this.unknown(
        PAGE_RULES,
        path,
        "Page tree node type does not establish its descendants."
      );
      return null;
    }
    // Only MediaBox and CropBox are inheritable (ISO 32000-1, Table 30).
    // An inconsistent /Parent cannot establish which inherited box applies.
    const unresolvedParent = { value: UNREADABLE, source: `${path}/Parent` };
    const pageBoxes = {
      MediaBox: this.pageBox(
        dict,
        "MediaBox",
        path,
        parentMatches ? inheritedBoxes.MediaBox : unresolvedParent
      ),
      CropBox: this.pageBox(
        dict,
        "CropBox",
        path,
        parentMatches ? inheritedBoxes.CropBox : unresolvedParent
      ),
    };
    if (leaf) {
      this.counts.pages++;
      this.pageBoundaries(dict, pageBoxes, path);
      this.forbidActions("6.5.2-2", dict, ["AA"], path);
      this.forbidEntry(PRESENTATION_STEPS, dict, "PresSteps", path);
      this.additionalActions(dict, path);
      this.pageAnnotations(dict.getRaw("Annots"), `${path}/Annots`);
      if (!isAbsent(dict.getRaw("PresSteps"))) {
        this.unknown(
          ACTION_RULES,
          `${path}/PresSteps`,
          "Presentation navigation is outside the inspected action paths."
        );
      }
      return 1;
    }
    const kids = this.resolve(dict.getRaw("Kids"));
    if (!Array.isArray(kids)) {
      if (kids !== UNREADABLE) {
        this.check(
          "PDF-PAGE-TREE",
          false,
          `${path}/Kids`,
          "Page tree /Kids is not an array."
        );
      }
      this.unknown(
        PAGE_RULES,
        `${path}/Kids`,
        "The page tree children could not be inspected."
      );
      return null;
    }
    let actual = 0;
    let complete = true;
    for (let i = 0; i < kids.length; i++) {
      const childPath = `${path}/Kids[${i}]`;
      if (this.visits >= MAX_VISITS) {
        this.unknown(
          PAGE_RULES,
          childPath,
          "Page tree traversal limit exceeded."
        );
        complete = false;
        break;
      }
      const child = kids[i];
      this.check(
        "PDF-PAGE-TREE",
        child instanceof Ref,
        childPath,
        "Page tree child is not an indirect reference."
      );
      const leaves = this.pageNode(child, raw, childPath, depth + 1, pageBoxes);
      if (isAbsent(leaves)) {
        complete = false;
      } else {
        actual += leaves;
      }
    }
    const count = this.resolve(dict.getRaw("Count"));
    const countPath = `${path}/Count`;
    if (count === UNREADABLE || !complete) {
      this.unknown(
        ["PDF-PAGE-TREE"],
        countPath,
        "The full descendant page count could not be established."
      );
    } else {
      this.check(
        "PDF-PAGE-TREE",
        Number.isSafeInteger(count) && count === actual,
        countPath,
        "/Count does not equal the number of descendant pages."
      );
    }
    return complete ? actual : null;
  }

  pageBox(dict, key, path, inherited) {
    const raw = dict.getRaw(key);
    const value = this.resolve(raw, true);
    return isAbsent(value)
      ? inherited
      : { value, source: referenceLocation(`${path}/${key}`, raw) };
  }

  pageBoundaries(dict, boxes, path) {
    // Check declared extents before clipping for presentation. An omitted
    // CropBox defaults to MediaBox, and the other boxes default to CropBox,
    // so the already inspected source rectangle determines their result.
    this.checkPageBoundary("MediaBox", boxes.MediaBox, path);
    if (boxes.CropBox) {
      this.checkPageBoundary("CropBox", boxes.CropBox, path);
    }
    for (const key of ["BleedBox", "TrimBox", "ArtBox"]) {
      const box = this.pageBox(dict, key, path);
      if (box) {
        this.checkPageBoundary(key, box, path);
      }
    }
  }

  checkPageBoundary(key, box, path) {
    const location = `${path}/${key}`;
    const value = box?.value;
    const coordinates =
      Array.isArray(value) && value.length === 4
        ? value.map(raw => this.resolve(raw, true))
        : null;
    const source = box?.source ?? location;
    if (!coordinates?.every(Number.isFinite)) {
      this.unknown(
        [PAGE_BOX_SIZE],
        location,
        `The page boundary at ${source} could not be established as a rectangle with four finite coordinates.`
      );
      return;
    }
    const [x1, y1, x2, y2] = coordinates;
    this.check(
      PAGE_BOX_SIZE,
      extentInRange(x1, x2) && extentInRange(y1, y2),
      location,
      `The page boundary at ${source} must measure ${MIN_PAGE_EXTENT} through ${MAX_PAGE_EXTENT} default user space units on each axis.`
    );
  }

  pageAnnotations(raw, path) {
    if (isAbsent(raw)) {
      return;
    }
    const entries = this.resolve(raw);
    if (!Array.isArray(entries)) {
      if (entries !== UNREADABLE) {
        this.check(
          "PDF-ANNOTATION",
          false,
          path,
          "Page /Annots is not an array."
        );
      }
      this.unknown(
        [...ANNOTATION_RULES, ...ACTION_RULES],
        path,
        "The page annotations could not be inspected."
      );
      return;
    }
    for (let i = 0; i < entries.length; i++) {
      const itemPath = `${path}[${i}]`;
      if (this.visits >= MAX_VISITS) {
        this.unknown(
          [...ANNOTATION_RULES, ...ACTION_RULES],
          itemPath,
          "Annotation traversal limit exceeded."
        );
        break;
      }
      this.check(
        "PDF-ANNOTATION",
        entries[i] instanceof Ref,
        itemPath,
        "Page /Annots item is not an indirect reference."
      );
      this.annotation(entries[i], itemPath);
    }
  }

  annotation(raw, path, depth = 0) {
    path = referenceLocation(path, raw);
    if (!this.take([...ANNOTATION_RULES, ...ACTION_RULES], path, depth)) {
      return;
    }
    const dict = this.resolve(raw);
    if (!(dict instanceof Dict)) {
      if (dict !== UNREADABLE) {
        this.check(
          "PDF-ANNOTATION",
          false,
          path,
          "Annotation is not a dictionary."
        );
      }
      this.unknown(
        [...ANNOTATION_RULES, ...ACTION_RULES],
        path,
        "Annotation could not be inspected."
      );
      return;
    }
    if (this.annotations.has(dict)) {
      return;
    }
    this.annotations.add(dict);
    this.counts.annotations++;
    const type = this.resolve(dict.getRaw("Type"));
    const subtype = this.resolve(dict.getRaw("Subtype"));
    if (type === UNREADABLE || subtype === UNREADABLE) {
      this.unknown(
        ["PDF-ANNOTATION"],
        path,
        "Annotation type information could not be resolved."
      );
    } else {
      this.check(
        "PDF-ANNOTATION",
        (isAbsent(type) || isName(type, "Annot")) && subtype instanceof Name,
        path,
        "Annotation has an invalid /Type or missing or invalid /Subtype."
      );
    }
    if (subtype === UNREADABLE) {
      this.unknown(
        ["6.3.1-1", "6.3.2-1", "6.3.3-1", "6.4.1-1"],
        path,
        "Annotation subtype could not be resolved."
      );
    } else {
      this.check(
        "6.3.1-1",
        subtype instanceof Name && ANNOTATIONS.has(subtype.name),
        `${path}/Subtype`,
        "Annotation type is not permitted in PDF/A-3."
      );
    }
    this.annotationFlags(dict, subtype, path);
    this.annotationAppearance(dict, subtype, path);
    if (isName(subtype, "Widget")) {
      const fieldType = this.resolve(dict.getRaw("FT"), true);
      if (
        !NON_SIGNATURE_TYPES.has(fieldType?.name) &&
        (!isAbsent(dict.getRaw("Parent")) || !isAbsent(dict.getRaw("V")))
      ) {
        this.signatureWidgets.set(dict, path);
      }
      this.forbidActions("6.4.1-1", dict, ["A", "AA"], path);
    } else if (!(subtype instanceof Name)) {
      this.signatureScope.unknown(path, "Cannot exclude a signature widget.");
    }
    this.actionEntry(dict, "A", path);
    this.additionalActions(dict, path);
    const popup = dict.getRaw("Popup");
    if (!isAbsent(popup)) {
      this.annotation(popup, `${path}/Popup`, depth + 1);
    }
  }

  annotationFlags(dict, subtype, path) {
    const flags = this.resolve(dict.getRaw("F"));
    const location = `${path}/F`;
    if (flags === UNREADABLE) {
      this.unknown(
        ["PDF-ANNOTATION", "6.3.2-1", "6.3.2-2"],
        location,
        "Annotation flags could not be resolved."
      );
      return;
    }
    if (subtype instanceof Name && !isName(subtype, "Popup")) {
      this.check(
        "6.3.2-1",
        !isAbsent(flags),
        location,
        "Non-Popup annotation lacks /F."
      );
    }
    if (isAbsent(flags)) {
      return;
    }
    const integer =
      Number.isInteger(flags) && flags >= 0 && flags <= 0xffffffff;
    this.check(
      "PDF-ANNOTATION",
      integer,
      location,
      "Annotation flags are not an unsigned 32-bit integer."
    );
    if (!integer) {
      this.check(
        "6.3.2-2",
        false,
        location,
        "An invalid /F value cannot satisfy the required annotation flags."
      );
      return;
    }
    this.check(
      "6.3.2-2",
      (flags & 0x4) !== 0 && (flags & 0x123) === 0,
      location,
      "Print must be set and Invisible, Hidden, NoView and ToggleNoView must be clear."
    );
  }

  annotationAppearance(dict, subtype, path) {
    const rawRect = this.resolve(dict.getRaw("Rect"));
    const rect =
      Array.isArray(rawRect) && rawRect.length === 4
        ? rawRect.map(value => this.resolve(value))
        : null;
    const validRect = rect?.every(Number.isFinite);
    if (rawRect === UNREADABLE || rect?.includes(UNREADABLE)) {
      this.unknown(
        ["PDF-ANNOTATION"],
        `${path}/Rect`,
        "Annotation rectangle could not be resolved."
      );
    } else {
      this.check(
        "PDF-ANNOTATION",
        validRect,
        `${path}/Rect`,
        "Annotation /Rect is not a numeric rectangle."
      );
    }
    const appearance = this.resolve(dict.getRaw("AP"), true);
    const location = `${path}/AP`;
    const exempt =
      isName(subtype, "Popup") ||
      isName(subtype, "Link") ||
      (validRect && rect[0] === rect[2] && rect[1] === rect[3]);
    if (
      appearance === UNREADABLE ||
      (!exempt &&
        isAbsent(appearance) &&
        (!validRect || !(subtype instanceof Name)))
    ) {
      this.unknown(
        ["6.3.3-1"],
        location,
        "Appearance presence or its exemption could not be established."
      );
    } else if (!exempt) {
      this.check(
        "6.3.3-1",
        appearance instanceof Dict,
        location,
        "Annotation requires an appearance dictionary."
      );
    }
    if (appearance === UNREADABLE) {
      this.unknown(
        ["6.3.3-2", ...APPEARANCE_TYPES],
        location,
        "Appearance dictionary could not be resolved."
      );
    } else if (!isAbsent(appearance)) {
      this.normalAppearance(appearance, dict, subtype, location);
    }
  }

  normalAppearance(appearance, annotation, subtype, location) {
    if (!(appearance instanceof Dict)) {
      this.check(
        "6.3.3-2",
        false,
        location,
        "/AP is not an appearance dictionary."
      );
      return;
    }
    const normalRaw = appearance.getRaw("N");
    const normal = this.resolve(normalRaw, true);
    if (isAbsent(normal)) {
      this.check("6.3.3-2", false, location, "Appearance dictionary lacks /N.");
      return;
    }
    this.appearanceType(
      annotation,
      subtype,
      normal,
      referenceLocation(`${location}/N`, normalRaw)
    );
    let uncertain = normal === UNREADABLE;
    let count = 0;
    for (const [key, raw] of appearance.getRawEntries()) {
      if (++count > MAX_VISITS) {
        uncertain = true;
        break;
      }
      if (key === "N") {
        continue;
      }
      const value = this.resolve(raw, true);
      if (value === UNREADABLE) {
        uncertain = true;
      } else if (!isAbsent(value)) {
        this.check(
          "6.3.3-2",
          false,
          location,
          "Appearance dictionary must contain only /N."
        );
        return;
      }
    }
    if (uncertain) {
      this.unknown(
        ["6.3.3-2"],
        location,
        "Appearance entries could not all be resolved."
      );
    } else {
      this.check("6.3.3-2", true, location);
    }
  }

  widgetFieldType(widget, location) {
    const seen = new Set();
    let node = widget;
    for (let depth = 0; node instanceof Dict; depth++) {
      if (seen.has(node) || !this.take(APPEARANCE_TYPES, location, depth)) {
        break;
      }
      seen.add(node);
      const type = this.resolve(node.getRaw("FT"), true);
      if (!isAbsent(type)) {
        return type;
      }
      node = this.resolve(node.getRaw("Parent"), true);
    }
    return UNREADABLE;
  }

  appearanceStream(value) {
    if (value === UNREADABLE) {
      return UNREADABLE;
    }
    if (!(value instanceof BaseStream)) {
      return false;
    }
    if (!(value.dict instanceof Dict)) {
      return UNREADABLE;
    }
    // ISO 32000-1, 12.5.5 defines an appearance stream as a Form XObject.
    const type = this.resolve(value.dict.getRaw("Type"), true);
    const subtype = this.resolve(value.dict.getRaw("Subtype"), true);
    if (
      (type !== UNREADABLE && !isAbsent(type) && !isName(type, "XObject")) ||
      (subtype !== UNREADABLE && !isName(subtype, "Form"))
    ) {
      return false;
    }
    return type === UNREADABLE || subtype === UNREADABLE ? UNREADABLE : true;
  }

  appearanceType(annotation, subtype, normal, location) {
    if (!(subtype instanceof Name)) {
      this.unknown(
        APPEARANCE_TYPES,
        location,
        "The annotation subtype could not be established."
      );
      return;
    }
    const widget = isName(subtype, "Widget");
    const field = widget && this.widgetFieldType(annotation, location);
    if (widget && !(field instanceof Name)) {
      this.unknown(
        APPEARANCE_TYPES,
        location,
        "The widget field type could not be established from /FT and /Parent."
      );
      return;
    }
    if (isName(field, "Btn")) {
      this.buttonAppearance(normal, location);
      return;
    }
    const stream = this.appearanceStream(normal);
    if (stream === UNREADABLE) {
      this.unknown(
        [STREAM_APPEARANCE],
        location,
        "The normal appearance stream could not be resolved."
      );
    } else {
      this.check(
        STREAM_APPEARANCE,
        stream,
        location,
        "The normal appearance must be a Form XObject stream."
      );
    }
  }

  buttonAppearance(normal, location) {
    if (normal === UNREADABLE) {
      this.unknown(
        [BUTTON_APPEARANCE],
        location,
        "The button appearance state dictionary could not be resolved."
      );
      return;
    }
    if (!(normal instanceof Dict)) {
      this.check(
        BUTTON_APPEARANCE,
        false,
        location,
        "A button requires a dictionary of normal appearance states."
      );
      return;
    }
    let count = 0;
    let incomplete = false;
    for (const [name, raw] of normal.getRawEntries()) {
      const path = referenceLocation(`${location}/${name.slice(0, 64)}`, raw);
      if (!this.take([BUTTON_APPEARANCE], path, 0)) {
        return;
      }
      const value = this.resolve(raw, true);
      if (isAbsent(value)) {
        continue;
      }
      const stream = this.appearanceStream(value);
      if (stream === false) {
        this.check(
          BUTTON_APPEARANCE,
          false,
          path,
          "Each button appearance state must be a Form XObject stream."
        );
        return;
      }
      if (stream === UNREADABLE) {
        incomplete = true;
      } else {
        count++;
      }
    }
    if (incomplete) {
      this.unknown(
        [BUTTON_APPEARANCE],
        location,
        "One or more button appearance states could not be resolved."
      );
    } else {
      this.check(
        BUTTON_APPEARANCE,
        count > 0,
        location,
        "A button appearance dictionary must define at least one state."
      );
    }
  }

  forbidActions(id, dict, keys, path) {
    let uncertain = false;
    for (const key of keys) {
      const raw = dict.getRaw(key);
      const value = this.resolve(raw);
      if (value === UNREADABLE) {
        uncertain = true;
      } else if (!isAbsent(value)) {
        this.check(
          id,
          false,
          path + "/" + key,
          "Object contains a prohibited action entry."
        );
        return;
      }
    }
    if (uncertain) {
      this.unknown([id], path, "Action entry could not be resolved.");
    } else {
      this.check(id, true, path);
    }
  }

  actionEntry(dict, key, path) {
    const raw = dict.getRaw(key);
    if (!isAbsent(raw)) {
      this.action(raw, `${path}/${key}`);
    }
  }

  additionalActions(dict, path) {
    const raw = dict.getRaw("AA");
    if (isAbsent(raw)) {
      return;
    }
    const aaPath = referenceLocation(`${path}/AA`, raw);
    const aa = this.resolve(raw);
    if (!(aa instanceof Dict)) {
      this.unknown(
        ACTION_RULES,
        aaPath,
        "Additional-actions dictionary could not be inspected."
      );
      return;
    }
    let index = 0;
    for (const [key, value] of aa.getRawEntries()) {
      if (index >= MAX_VISITS || this.visits >= MAX_VISITS) {
        this.unknown(
          ACTION_RULES,
          aaPath,
          "Additional-actions traversal limit exceeded."
        );
        break;
      }
      if (!isAbsent(value)) {
        const label = /^[A-Z]{1,3}$/i.test(key) ? `/${key}` : `[${index}]`;
        this.action(value, aaPath + label);
      }
      index++;
    }
  }

  action(raw, path, depth = 0, active = new Set()) {
    path = referenceLocation(path, raw);
    if (!this.take(ACTION_RULES, path, depth)) {
      return;
    }
    const dict = this.resolve(raw);
    if (!(dict instanceof Dict) || active.has(dict)) {
      this.unknown(
        ACTION_RULES,
        path,
        "Action dictionary is unreadable or the action chain is cyclic."
      );
      return;
    }
    if (this.actions.has(dict)) {
      return;
    }
    this.actions.add(dict);
    active.add(dict);
    this.counts.actions++;
    const type = this.resolve(dict.getRaw("S"));
    if (type === UNREADABLE) {
      this.unknown(
        ACTION_RULES,
        `${path}/S`,
        "Action type could not be resolved."
      );
    } else {
      this.check(
        "6.5.1-1",
        type instanceof Name && ACTIONS.has(type.name),
        `${path}/S`,
        "Action type is missing or not permitted in PDF/A-3."
      );
    }
    if (isName(type, "Named")) {
      const name = this.resolve(dict.getRaw("N"));
      if (name === UNREADABLE) {
        this.unknown(
          ["6.5.1-2"],
          `${path}/N`,
          "Named action value could not be resolved."
        );
      } else {
        this.check(
          "6.5.1-2",
          name instanceof Name && NAMED_ACTIONS.has(name.name),
          `${path}/N`,
          "Named action is not a permitted page navigation action."
        );
      }
    }
    const next = dict.getRaw("Next");
    if (!isAbsent(next)) {
      const value = this.resolve(next);
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          if (this.visits >= MAX_VISITS) {
            this.unknown(
              ACTION_RULES,
              path,
              "Action-chain traversal limit exceeded."
            );
            break;
          }
          this.action(value[i], `${path}/Next[${i}]`, depth + 1, active);
        }
      } else {
        this.action(next, `${path}/Next`, depth + 1, active);
      }
    }
    active.delete(dict);
  }

  optionalContent(raw, path) {
    path = referenceLocation(path, raw);
    const properties = this.resolve(raw, true);
    if (isAbsent(properties)) {
      return;
    }
    if (!(properties instanceof Dict)) {
      this.unknown(
        OPTIONAL_CONTENT_RULES,
        path,
        "Optional-content properties could not be inspected."
      );
      return;
    }
    const names = new Set();
    let groups;
    const getGroups = () =>
      (groups ??= this.optionalContentGroups(properties.getRaw("OCGs"), path));
    const defaultConfig = properties.getRaw("D");
    if (!isAbsent(defaultConfig)) {
      this.optionalContentConfig(defaultConfig, `${path}/D`, names, getGroups);
    }
    const configsRaw = properties.getRaw("Configs");
    const configs = this.resolve(configsRaw, true);
    const configsPath = referenceLocation(`${path}/Configs`, configsRaw);
    if (isAbsent(configs)) {
      return;
    }
    if (!Array.isArray(configs)) {
      this.unknown(
        OPTIONAL_CONTENT_RULES,
        configsPath,
        "Alternate optional-content configurations could not be inspected."
      );
      return;
    }
    for (let i = 0; i < configs.length; i++) {
      if (this.visits >= MAX_VISITS) {
        this.unknown(
          OPTIONAL_CONTENT_RULES,
          configsPath,
          "Optional-content configuration traversal limit exceeded."
        );
        break;
      }
      this.optionalContentConfig(
        configs[i],
        `${configsPath}[${i}]`,
        names,
        getGroups
      );
    }
  }

  optionalContentConfig(raw, path, names, getGroups) {
    path = referenceLocation(path, raw);
    if (!this.take(OPTIONAL_CONTENT_RULES, path, 0)) {
      return;
    }
    const config = this.resolve(raw, true);
    if (!(config instanceof Dict)) {
      this.unknown(
        OPTIONAL_CONTENT_RULES,
        path,
        "Optional-content configuration could not be inspected."
      );
      return;
    }
    const nameRaw = config.getRaw("Name");
    const name = this.resolve(nameRaw, true);
    const namePath = referenceLocation(`${path}/Name`, nameRaw);
    if (name === UNREADABLE) {
      this.unknown(
        ["6.9-1", "6.9-2"],
        namePath,
        "Optional-content configuration name could not be resolved."
      );
    } else {
      const text = typeof name === "string" ? stringToPDFString(name) : null;
      this.check(
        "6.9-1",
        !!text,
        namePath,
        "Optional-content configuration must have a nonempty /Name text string."
      );
      this.check(
        "6.9-2",
        !names.has(text),
        namePath,
        "Optional-content configuration /Name duplicates another name."
      );
      if (text !== null) {
        names.add(text);
      }
    }
    this.check(
      "6.9-4",
      !config.has("AS"),
      `${path}/AS`,
      "PDF/A-3 prohibits the /AS key in optional-content configurations."
    );
    this.optionalContentOrder(
      config.getRaw("Order"),
      `${path}/Order`,
      getGroups
    );
  }

  optionalContentGroups(raw, path) {
    const inventory = inspectPdfAOptionalContentGroups(this.xref);
    const registered = this.resolve(raw, true);
    if (!Array.isArray(registered)) {
      inventory.complete = false;
      return inventory;
    }
    // Keep the catalog groups we can establish if the xref scan is incomplete.
    for (let i = 0; i < registered.length; i++) {
      const location = `${path}/OCGs[${i}]`;
      if (!this.take([OPTIONAL_CONTENT_ORDER], location, 0)) {
        inventory.complete = false;
        break;
      }
      const ref = registered[i];
      if (this.isOptionalContentGroup(ref, this.resolve(ref, true))) {
        inventory.refs.add(ref.toString());
      } else {
        inventory.complete = false;
      }
    }
    return inventory;
  }

  isOptionalContentGroup(ref, dict) {
    return (
      ref instanceof Ref &&
      dict instanceof Dict &&
      isName(this.resolve(dict.getRaw("Type")), "OCG")
    );
  }

  optionalContentOrder(raw, path, getGroups) {
    path = referenceLocation(path, raw);
    const order = this.resolve(raw, true);
    if (isAbsent(order)) {
      this.check(OPTIONAL_CONTENT_ORDER, true, path);
      return;
    }
    if (!Array.isArray(order)) {
      this.unknown(
        [OPTIONAL_CONTENT_ORDER],
        path,
        "Optional-content order could not be inspected as an array."
      );
      return;
    }
    const refs = new Set();
    if (!this.orderGroups(order, path, 0, refs, new Set())) {
      return;
    }
    const inventory = getGroups();
    for (const id of inventory.refs) {
      if (!refs.has(id)) {
        const { num, gen } = Ref.fromString(id);
        this.check(
          OPTIONAL_CONTENT_ORDER,
          false,
          path,
          `Optional-content group ${num} ${gen} R is missing from /Order.`
        );
        return;
      }
    }
    if (!inventory.complete) {
      this.unknown(
        [OPTIONAL_CONTENT_ORDER],
        path,
        "The complete set of optional-content groups could not be established."
      );
    } else {
      this.check(OPTIONAL_CONTENT_ORDER, true, path);
    }
  }

  orderGroups(order, path, depth, refs, active) {
    if (active.has(order)) {
      this.unknown(
        [OPTIONAL_CONTENT_ORDER],
        path,
        "Optional-content order contains a cyclic array."
      );
      return false;
    }
    active.add(order);
    for (let i = 0; i < order.length; i++) {
      const raw = order[i];
      const location = referenceLocation(`${path}[${i}]`, raw);
      if (!this.take([OPTIONAL_CONTENT_ORDER], location, depth)) {
        return false;
      }
      const value = this.resolve(raw, true);
      if (Array.isArray(value)) {
        if (!this.orderGroups(value, location, depth + 1, refs, active)) {
          return false;
        }
      } else if (this.isOptionalContentGroup(raw, value)) {
        refs.add(raw.toString());
      } else if (!(typeof value === "string" && depth > 0 && i === 0)) {
        this.unknown(
          [OPTIONAL_CONTENT_ORDER],
          location,
          "Optional-content order entry is unreadable or has an invalid type."
        );
        return false;
      }
    }
    active.delete(order);
    return true;
  }

  catalogNames(raw, path) {
    const names = this.resolve(raw, true);
    if (isAbsent(names)) {
      this.check(
        ALTERNATE_PRESENTATIONS,
        true,
        `${path}/AlternatePresentations`
      );
      return;
    }
    if (!(names instanceof Dict)) {
      this.unknown(
        [ALTERNATE_PRESENTATIONS, ...ACTION_RULES],
        path,
        "The catalog name dictionary could not be inspected."
      );
      return;
    }
    this.forbidEntry(
      ALTERNATE_PRESENTATIONS,
      names,
      "AlternatePresentations",
      path
    );
    if (!isAbsent(names.getRaw("AlternatePresentations"))) {
      this.unknown(
        ACTION_RULES,
        `${path}/AlternatePresentations`,
        "Alternate presentations are outside the inspected action paths."
      );
    }
    const js = names.getRaw("JavaScript");
    if (!isAbsent(js)) {
      this.nameTree(js, `${path}/JavaScript`, 0);
    }
  }

  nameTree(raw, path, depth) {
    path = referenceLocation(path, raw);
    if (!this.take(ACTION_RULES, path, depth)) {
      return;
    }
    const node = this.resolve(raw);
    if (!(node instanceof Dict) || this.nameNodes.has(node)) {
      this.unknown(
        ACTION_RULES,
        path,
        "JavaScript name tree is unreadable, repeated or cyclic."
      );
      return;
    }
    this.nameNodes.add(node);
    this.counts.nameTreeNodes++;
    const kids = this.resolve(node.getRaw("Kids"));
    const names = this.resolve(node.getRaw("Names"));
    if (
      (!isAbsent(kids) && !Array.isArray(kids)) ||
      (!isAbsent(names) && (!Array.isArray(names) || names.length % 2)) ||
      (isAbsent(kids) && isAbsent(names))
    ) {
      this.unknown(
        ACTION_RULES,
        path,
        "JavaScript name tree has an unsupported node shape."
      );
    }
    if (Array.isArray(kids)) {
      for (let i = 0; i < kids.length; i++) {
        if (this.visits >= MAX_VISITS) {
          this.unknown(
            ACTION_RULES,
            path,
            "JavaScript name-tree traversal limit exceeded."
          );
          break;
        }
        this.nameTree(kids[i], `${path}/Kids[${i}]`, depth + 1);
      }
    }
    if (Array.isArray(names)) {
      for (let i = 1; i < names.length; i += 2) {
        if (this.visits >= MAX_VISITS) {
          this.unknown(
            ACTION_RULES,
            path,
            "JavaScript name-tree traversal limit exceeded."
          );
          break;
        }
        const location = `${path}/Names[${i}]`;
        // The name tree defines document-level JavaScript actions. A
        // differently typed value is not evidence of a valid action path.
        const entry = this.resolve(names[i]);
        if (
          !(entry instanceof Dict) ||
          !isName(this.resolve(entry.getRaw("S")), "JavaScript")
        ) {
          this.unknown(
            ACTION_RULES,
            location,
            "Unexpected value in the JavaScript name tree."
          );
        }
        this.action(names[i], location);
      }
    }
  }

  outlines(raw, path) {
    if (isAbsent(raw)) {
      return;
    }
    const root = this.resolve(raw);
    if (!(root instanceof Dict)) {
      this.unknown(
        ACTION_RULES,
        path,
        "Outline dictionary could not be inspected."
      );
      return;
    }
    this.outlineChildren(root, path, 0);
  }

  outlineChildren(dict, path, depth) {
    let raw = dict.getRaw("First");
    let lastItem = null;
    let index = 0;
    while (!isAbsent(raw)) {
      const location = referenceLocation(`${path}/Items[${index++}]`, raw);
      if (!this.take(ACTION_RULES, location, depth)) {
        return;
      }
      const item = this.resolve(raw);
      if (!(item instanceof Dict) || this.outlineItems.has(item)) {
        this.unknown(
          ACTION_RULES,
          location,
          "Outline item is unreadable, repeated or cyclic."
        );
        return;
      }
      this.outlineItems.add(item);
      this.counts.outlineItems++;
      this.actionEntry(item, "A", location);
      this.outlineChildren(item, location, depth + 1);
      raw = item.getRaw("Next");
      lastItem = item;
    }
    const last = dict.getRaw("Last");
    if (
      (!isAbsent(last) || lastItem !== null) &&
      this.resolve(last) !== lastItem
    ) {
      this.unknown(
        ACTION_RULES,
        `${path}/Last`,
        "Outline endpoints do not identify the same traversable list."
      );
    }
  }

  acroForm(raw, path) {
    const form = this.resolve(raw, true);
    if (isAbsent(form)) {
      return;
    }
    path = referenceLocation(path, raw);
    if (!(form instanceof Dict)) {
      this.unknown(
        [
          ...FORM_FIELD_RULES,
          NEED_APPEARANCES,
          XFA,
          ...(this.docMDP ? [SIGNATURE_REFERENCES] : []),
        ],
        path,
        "Interactive form dictionary could not be inspected."
      );
      return;
    }
    const flag = form.getRaw("NeedAppearances");
    const flagPath = referenceLocation(`${path}/NeedAppearances`, flag);
    const needAppearances = this.resolve(flag, true);
    if (needAppearances === UNREADABLE) {
      this.unknown(
        [NEED_APPEARANCES],
        flagPath,
        "/NeedAppearances could not be resolved."
      );
    } else {
      this.check(
        NEED_APPEARANCES,
        isAbsent(needAppearances) || needAppearances === false,
        flagPath,
        "/NeedAppearances must be absent or the Boolean false."
      );
    }
    if (!isAbsent(this.forbidEntry(XFA, form, "XFA", path))) {
      this.unknown(
        ACTION_RULES,
        `${path}/XFA`,
        "XFA is outside the inspected action paths."
      );
    }
    this.fields(form.getRaw("Fields"), `${path}/Fields`, 0);
  }

  checkSignature(signature, raw, owner, path) {
    if (this.fieldSignatures.has(signature)) {
      return;
    }
    this.fieldSignatures.add(signature);
    this.signatureScope.present(path, "Signature field value found.");
    const coverage = checkSignatureRange(
      this.xref,
      signature,
      raw,
      this.signatureBudget,
      owner
    );
    this.note(
      SIGNATURE_RULES[0],
      coverage.status,
      path + "/ByteRange",
      coverage.detail
    );
    // Keep an invalid byte range independent of certificate presence and
    // signer count. A repaired or ambiguous string is not reliable evidence.
    const contents = signature.getRaw("Contents");
    const location = path + "/Contents";
    // ISO 32000-1, Table 252 requires a hexadecimal string in the
    // presence of ByteRange. Literal strings can carry identical DER bytes.
    if (isAbsent(signature.getRaw("ByteRange"))) {
      this.note(
        SIGNATURE_HEX,
        "not-applicable",
        location,
        "No ByteRange entry."
      );
    } else if (typeof coverage.hexString === "boolean") {
      this.check(
        SIGNATURE_HEX,
        coverage.hexString,
        location,
        "Contents must be a hexadecimal string when ByteRange is present."
      );
    } else if (contents instanceof Ref || typeof contents === "string") {
      this.unknown(
        [SIGNATURE_HEX],
        location,
        "Original Contents syntax unavailable."
      );
    } else {
      this.note(SIGNATURE_HEX, "fail", location, "Missing Contents string.");
    }
    if (coverage.contentsUnverified || contents instanceof Ref) {
      this.unknown(
        SIGNATURE_RULES.slice(1),
        location,
        "The original signature string could not be verified."
      );
    } else if (typeof contents !== "string") {
      for (const id of SIGNATURE_RULES.slice(1)) {
        this.note(
          id,
          "fail",
          location,
          "A signature requires a Contents string containing DER SignedData."
        );
      }
    } else {
      for (const item of checkSignatureContents(stringToBytes(contents))) {
        this.note(item.id, item.status, location, item.detail);
      }
    }
  }

  // ISO 32000-1, Table 220 and 12.7.4.5: /FT and /V are inheritable.
  // An empty signature field is not a signature. A dictionary is sufficient
  // to trigger all three rules even with missing or malformed /Contents.
  signatureField(field, location, parent) {
    const type = this.resolve(field.getRaw("FT"), true) ?? parent?.type;
    const local = field.getRaw("V");
    const raw = local ?? parent?.value;
    const owner = isAbsent(local) ? parent?.owner : field;
    const linked =
      parent?.linked !== false &&
      (this.resolve(field.getRaw("Parent"), true) ?? null) ===
        (parent?.field ?? null);
    if (!linked) {
      this.signatureScope.unknown(location, "Conflicting form field ancestry.");
    } else if (isName(type, "Sig")) {
      const value = this.resolve(raw, true);
      const path = referenceLocation(`${location}/V`, raw);
      if (value instanceof Dict) {
        this.checkSignature(value, raw, owner, path);
      } else if (!isAbsent(value)) {
        this.signatureScope.unknown(path, "Unreadable signature field value.");
      }
    } else if (
      !NON_SIGNATURE_TYPES.has(type?.name) &&
      (!isAbsent(raw) || !isAbsent(type))
    ) {
      this.signatureScope.unknown(location, "Unresolved form field type.");
    }
    return { field, type, value: raw, owner, linked };
  }

  fields(raw, path, depth, parent = null) {
    const rules = this.docMDP
      ? [...FORM_FIELD_RULES, SIGNATURE_REFERENCES]
      : FORM_FIELD_RULES;
    const fields = this.resolve(raw);
    if (!Array.isArray(fields)) {
      this.unknown(
        rules,
        path,
        "Interactive form field list could not be inspected."
      );
      return;
    }
    for (let i = 0; i < fields.length; i++) {
      const location = referenceLocation(`${path}[${i}]`, fields[i]);
      if (!this.take(rules, location, depth)) {
        return;
      }
      const field = this.resolve(fields[i]);
      if (!(field instanceof Dict) || this.formFields.has(field)) {
        this.unknown(
          rules,
          location,
          "Interactive field is unreadable, repeated or cyclic."
        );
        continue;
      }
      this.formFields.add(field);
      const scope = this.signatureField(field, location, parent);
      if (this.docMDP && isName(scope.type, "Sig")) {
        this.signatureReferences(field.getRaw("V"), location + "/V");
      } else if (this.docMDP && scope.type === UNREADABLE) {
        this.unknown(
          [SIGNATURE_REFERENCES],
          location + "/FT",
          "Unreadable field type."
        );
      }
      const subtype = this.resolve(field.getRaw("Subtype"), true);
      if (subtype === UNREADABLE) {
        this.unknown(
          ["6.4.1-1", ...APPEARANCE_TYPES],
          location,
          "The field subtype could not be resolved."
        );
      }
      const widget = isName(subtype, "Widget");
      // Separate widget-only children are annotation dictionaries, not fields.
      if (
        !widget ||
        depth === 0 ||
        !isAbsent(field.getRaw("T")) ||
        !isAbsent(field.getRaw("FT"))
      ) {
        this.counts.formFields++;
        this.forbidActions("6.4.1-2", field, ["A", "AA"], location);
      }
      if (widget) {
        this.annotation(fields[i], `${path}[${i}]`);
      } else {
        this.actionEntry(field, "A", location);
        this.additionalActions(field, location);
      }
      const kids = field.getRaw("Kids");
      if (!isAbsent(kids)) {
        this.fields(kids, `${location}/Kids`, depth + 1, scope);
      }
    }
  }

  signatureChecks() {
    const scope = this.signatureScope;
    return scope.checks().map(item => {
      const finding = this.checks.get(item.id);
      if (!scope.occurrence || !finding) {
        return item;
      }
      if (scope.incomplete && finding.status === "pass") {
        return { ...item, ...scope.incomplete };
      }
      return { ...finding, applicability: "applicable" };
    });
  }

  finish() {
    return {
      checks: ALL_RULES.flatMap(id =>
        id === SIGNATURE_RULES
          ? this.signatureChecks()
          : this.checks.get(id) || {
              id,
              status: "not-applicable",
              location: "",
              detail: "No applicable object in the inspected document graph.",
            }
      ),
      counts: this.counts,
    };
  }
}

function inspectPdfADocument(xref, trusted) {
  const inspection = new PdfADocumentInspection(xref);
  if (!trusted) {
    inspection.unknown(
      ALL_RULES,
      "/Root",
      "Recovered or incomplete cross-references cannot establish the effective document graph."
    );
  } else {
    inspection.inspect(xref.trailer.getRaw("Root"));
  }
  return inspection.finish();
}

export { inspectPdfADocument };
