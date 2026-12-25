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

import {
  checkFontFlags,
  checkReservedFontFlags,
} from "../../packages/pdfa-validator/index.js";
import { Dict, isName, Name, Ref } from "./primitives.js";
import {
  resolvePdfAObject,
  UNREADABLE_PDF_A_OBJECT,
} from "./pdfa_object_inspection.js";
import { BaseStream } from "./base_stream.js";

const PDF_A_NAME_RULE = "6.1.8-1";
const FLAG_CHECKS = {
  "PDF-FONT-FLAGS": checkFontFlags,
  "PDF-FONT-FLAGS-RESERVED": checkReservedFontFlags,
};
const MAX_DEPTH = 64;
const MAX_VISITS = 65_536;
const MAX_REFS = 32_768;
const MAX_XREF_SLOTS = 262_144;
const MAX_NAME_BYTES = 65_536;
const RANK = { "not-applicable": 0, pass: 1, unknown: 2, fail: 3 };
const UTF8 = new TextDecoder("utf-8", { fatal: true });
const absent = value => value === undefined || value === null;

function nameFinding(status, location, detail) {
  return { id: PDF_A_NAME_RULE, status, location, detail };
}

class NameInspection {
  constructor(xref) {
    this.xref = xref;
    this.result = nameFinding(
      "not-applicable",
      "",
      "No applicable PDF name found."
    );
    this.fontFlags = Object.keys(FLAG_CHECKS).map(id => ({
      id,
      status: "not-applicable",
      location: "",
      detail: "No font descriptor found in the effective PDF objects.",
    }));
    this.remaining = MAX_VISITS;
    this.objects = new Set();
    this.fonts = new Set();
    this.descriptors = new Map();
    // Reuse the bounded inventory of effective objects for ISO 19005-3 E.2.
    // A file specification need not occur in the EmbeddedFiles name tree.
    this.fileInventory = {
      entries: [],
      streamOwners: new Map(),
      hasCharProcs: false,
      incomplete: false,
    };
    this.inventoryError = null;
    this.resourcesSeen = new Set();
    this.patternsSeen = new Set();
    this.colorSpaces = new Set();
    this.structRoots = new Set();
    this.structItems = new Set();
    this.counts = { fontNames: 0, colorantNames: 0, structureNames: 0 };
  }

  note(status, path, detail) {
    if (RANK[status] > RANK[this.result.status]) {
      this.result = nameFinding(status, path, detail);
    }
  }

  noteFlags(location, flags, unavailable = null) {
    if (unavailable) {
      this.inventoryError ??= { location, detail: unavailable };
    }
    // The strongest findings may come from different descriptors.
    for (const finding of this.fontFlags) {
      const { status, detail } = unavailable
        ? { status: "unknown", detail: unavailable }
        : FLAG_CHECKS[finding.id](flags);
      if (RANK[status] > RANK[finding.status]) {
        Object.assign(finding, { status, location, detail });
      }
    }
  }

  incomplete(path, detail) {
    this.fileInventory.incomplete = true;
    this.note("unknown", path, detail);
    this.noteFlags(path, null, detail);
  }

  take(path, depth) {
    if (this.remaining > 0 && depth <= MAX_DEPTH) {
      this.remaining--;
      return true;
    }
    this.incomplete(path, "The PDF object inspection limit was reached.");
    return false;
  }

  resolve(raw, path) {
    const value = resolvePdfAObject(this.xref, raw);
    if (value === UNREADABLE_PDF_A_OBJECT || value instanceof Ref) {
      this.note("unknown", path, "The PDF object could not be resolved.");
      return undefined;
    }
    return value;
  }

  occurrence(value, path, kind) {
    if (absent(value)) {
      return;
    }
    if (!(value instanceof Name)) {
      this.note(
        "unknown",
        path,
        "The expected PDF name could not be identified."
      );
      return;
    }
    this.counts[kind]++;
    // Lexer.getName retains source bytes in code units after #xx expansion.
    // A WHATWG latin1 encoder would reinterpret the bytes in the C1 range.
    const { name } = value;
    if (name.length > MAX_NAME_BYTES) {
      this.note("unknown", path, "The PDF name byte limit was reached.");
      return;
    }
    const bytes = new Uint8Array(name.length);
    for (let i = 0; i < name.length; i++) {
      const byte = name.charCodeAt(i);
      if (byte > 255) {
        this.note(
          "unknown",
          path,
          "The source bytes of a PDF name are unavailable."
        );
        return;
      }
      bytes[i] = byte;
    }
    try {
      UTF8.decode(bytes);
      this.note("pass", path, "Applicable PDF names are valid UTF-8.");
    } catch {
      this.note("fail", path, "The PDF name byte sequence is not valid UTF-8.");
    }
  }

  field(owner, key, path, kind) {
    const location = `${path}/${key}`;
    this.occurrence(this.resolve(owner.getRaw(key), location), location, kind);
  }

  objectDictionary(raw, path) {
    const value = this.resolve(raw, path);
    if (value instanceof Dict) {
      return value;
    }
    if (!absent(value)) {
      this.note(
        "unknown",
        path,
        "The expected PDF dictionary could not be inspected."
      );
    }
    return null;
  }

  fontDescriptor(raw, path, font = null) {
    const descriptor = this.objectDictionary(raw, path);
    if (!descriptor) {
      if (!absent(raw)) {
        this.noteFlags(path, null, "Cannot resolve the font descriptor.");
      }
      return;
    }
    const entry = this.descriptors.get(descriptor);
    if (entry) {
      if (font) {
        entry.fonts.push(font);
      }
      return;
    }
    this.descriptors.set(descriptor, { path, fonts: font ? [font] : [] });
    this.field(descriptor, "FontName", path, "fontNames");
    // Table 123 applies even to unused resources. Reuse this bounded
    // inventory rather than limiting the check to text-showing operators.
    const flags = resolvePdfAObject(this.xref, descriptor.getRaw("Flags"));
    this.noteFlags(`${path}/Flags`, flags);
  }

  font(raw, path, depth) {
    if (!this.take(path, depth)) {
      return;
    }
    const font = this.objectDictionary(raw, path);
    if (!font || this.fonts.has(font)) {
      return;
    }
    this.fonts.add(font);
    this.field(font, "BaseFont", path, "fontNames");
    this.fontDescriptor(
      font.getRaw("FontDescriptor"),
      `${path}/FontDescriptor`,
      font
    );
    const descendants = this.resolve(
      font.getRaw("DescendantFonts"),
      `${path}/DescendantFonts`
    );
    if (Array.isArray(descendants)) {
      for (let i = 0; i < descendants.length && this.take(path, depth); i++) {
        this.font(descendants[i], `${path}/DescendantFonts[${i}]`, depth + 1);
      }
    } else if (!absent(descendants)) {
      this.note(
        "unknown",
        path,
        "The descendant fonts could not be inspected."
      );
    }
    if (
      isName(this.resolve(font.getRaw("Subtype"), `${path}/Subtype`), "Type3")
    ) {
      this.resources(font.getRaw("Resources"), `${path}/Resources`, depth + 1);
    }
  }

  resources(raw, path, depth) {
    if (!this.take(path, depth)) {
      return;
    }
    const resources = this.objectDictionary(raw, path);
    if (!resources || this.resourcesSeen.has(resources)) {
      return;
    }
    this.resourcesSeen.add(resources);
    for (const [role, inspect] of [
      ["Font", this.font],
      ["ColorSpace", this.colorSpace],
      ["Shading", this.shading],
      ["Pattern", this.pattern],
    ]) {
      const location = `${path}/${role}`;
      const entries = this.objectDictionary(resources.getRaw(role), location);
      if (!entries) {
        continue;
      }
      for (const [key, value] of entries.getRawEntries()) {
        if (!this.take(path, depth)) {
          break;
        }
        inspect.call(this, value, `${location}/${key.slice(0, 64)}`, depth + 1);
      }
    }
  }

  shading(raw, path, depth) {
    const value = this.resolve(raw, path);
    const dict = value instanceof BaseStream ? value.dict : value;
    if (dict instanceof Dict) {
      this.colorSpace(
        dict.getRaw("ColorSpace"),
        `${path}/ColorSpace`,
        depth + 1
      );
    } else if (!absent(dict)) {
      this.note(
        "unknown",
        path,
        "The shading color space could not be inspected."
      );
    }
  }

  pattern(raw, path, depth) {
    if (!this.take(path, depth)) {
      return;
    }
    const value = this.resolve(raw, path);
    const dict = value instanceof BaseStream ? value.dict : value;
    if (!(dict instanceof Dict) || this.patternsSeen.has(dict)) {
      return;
    }
    this.patternsSeen.add(dict);
    const kind = this.resolve(
      dict.getRaw("PatternType"),
      `${path}/PatternType`
    );
    if (kind === 1) {
      this.resources(dict.getRaw("Resources"), `${path}/Resources`, depth + 1);
    } else if (kind === 2) {
      this.shading(dict.getRaw("Shading"), `${path}/Shading`, depth + 1);
    }
  }

  nameArray(raw, path, depth) {
    const names = this.resolve(raw, path);
    if (!Array.isArray(names)) {
      if (!absent(names)) {
        this.note(
          "unknown",
          path,
          "The colorant names could not be inspected."
        );
      }
      return;
    }
    for (let i = 0; i < names.length && this.take(path, depth); i++) {
      const location = `${path}[${i}]`;
      this.occurrence(
        this.resolve(names[i], location),
        location,
        "colorantNames"
      );
    }
  }

  colorants(raw, path, depth, spaces = false) {
    const dictionary = this.objectDictionary(raw, path);
    if (!dictionary) {
      return;
    }
    for (const [key, value] of dictionary.getRawEntries()) {
      if (!this.take(path, depth)) {
        break;
      }
      const location = `${path}/${key.slice(0, 64)}`;
      this.occurrence(Name.get(key), location, "colorantNames");
      if (spaces) {
        this.colorSpace(value, location, depth + 1);
      }
    }
  }

  deviceAttributes(raw, path, depth) {
    const attrs = this.objectDictionary(raw, path);
    if (!attrs) {
      return;
    }
    this.colorants(attrs.getRaw("Colorants"), `${path}/Colorants`, depth, true);
    const process = this.objectDictionary(
      attrs.getRaw("Process"),
      `${path}/Process`
    );
    if (process) {
      this.colorSpace(
        process.getRaw("ColorSpace"),
        `${path}/Process/ColorSpace`,
        depth + 1
      );
      this.nameArray(
        process.getRaw("Components"),
        `${path}/Process/Components`,
        depth
      );
    }
    const hints = this.objectDictionary(
      attrs.getRaw("MixingHints"),
      `${path}/MixingHints`
    );
    if (hints) {
      this.nameArray(
        hints.getRaw("PrintingOrder"),
        `${path}/MixingHints/PrintingOrder`,
        depth
      );
      for (const key of ["Solidities", "DotGain"]) {
        this.colorants(hints.getRaw(key), `${path}/MixingHints/${key}`, depth);
      }
    }
  }

  colorSpace(raw, path, depth = 0) {
    if (!this.take(path, depth)) {
      return;
    }
    const space = this.resolve(raw, path);
    if (!Array.isArray(space) || this.colorSpaces.has(space)) {
      return;
    }
    this.colorSpaces.add(space);
    const kind = this.resolve(space[0], `${path}[0]`);
    if (isName(kind, "Separation")) {
      this.occurrence(
        this.resolve(space[1], `${path}[1]`),
        `${path}[1]`,
        "colorantNames"
      );
      this.colorSpace(space[2], `${path}[2]`, depth + 1);
    } else if (isName(kind, "DeviceN")) {
      this.nameArray(space[1], `${path}[1]`, depth);
      this.colorSpace(space[2], `${path}[2]`, depth + 1);
      this.deviceAttributes(space[4], `${path}[4]`, depth + 1);
    } else if (
      isName(kind, "Indexed") ||
      isName(kind, "I") ||
      isName(kind, "Pattern")
    ) {
      this.colorSpace(space[1], `${path}[1]`, depth + 1);
    } else if (isName(kind, "ICCBased")) {
      const profile = this.resolve(space[1], `${path}[1]`);
      if (profile instanceof BaseStream && profile.dict instanceof Dict) {
        this.colorSpace(
          profile.dict.getRaw("Alternate"),
          `${path}[1]/Alternate`,
          depth + 1
        );
      } else if (!absent(profile)) {
        this.note(
          "unknown",
          path,
          "The ICCBased alternate color space could not be inspected."
        );
      }
    }
  }

  structRoot(raw, path, depth) {
    const root = this.objectDictionary(raw, path);
    if (!root || this.structRoots.has(root)) {
      return;
    }
    this.structRoots.add(root);
    const roles = this.objectDictionary(
      root.getRaw("RoleMap"),
      `${path}/RoleMap`
    );
    if (roles) {
      for (const [key, rawRole] of roles.getRawEntries()) {
        if (!this.take(path, depth)) {
          break;
        }
        const location = `${path}/RoleMap/${key.slice(0, 64)}`;
        this.occurrence(Name.get(key), location, "structureNames");
        this.occurrence(
          this.resolve(rawRole, location),
          location,
          "structureNames"
        );
      }
    }
    this.structItem(root.getRaw("K"), `${path}/K`, depth + 1);
  }

  structItem(raw, path, depth) {
    if (!this.take(path, depth)) {
      return;
    }
    const item = this.resolve(raw, path);
    if (
      (!Array.isArray(item) && !(item instanceof Dict)) ||
      this.structItems.has(item)
    ) {
      return;
    }
    this.structItems.add(item);
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length && this.take(path, depth); i++) {
        this.structItem(item[i], `${path}[${i}]`, depth + 1);
      }
      return;
    }
    const type = this.resolve(item.getRaw("Type"), `${path}/Type`);
    if (type === null || !item.has("Type") || isName(type, "StructElem")) {
      this.field(item, "S", path, "structureNames");
      this.structItem(item.getRaw("K"), `${path}/K`, depth + 1);
    }
  }

  dictionary(dict, stream, path, depth) {
    const type = this.resolve(dict.getRaw("Type"), `${path}/Type`);
    const subtype = this.resolve(dict.getRaw("Subtype"), `${path}/Subtype`);
    const untyped = type === null || !dict.has("Type");
    if (isName(type, "Font")) {
      this.font(dict, path, depth + 1);
    } else if (isName(type, "FontDescriptor")) {
      this.fontDescriptor(dict, path);
    } else if (isName(type, "StructElem")) {
      this.structItem(dict, path, depth + 1);
    } else if (isName(type, "StructTreeRoot")) {
      this.structRoot(dict, path, depth + 1);
    }
    const page = isName(type, "Page") || isName(type, "Pages");
    const form =
      stream && isName(subtype, "Form") && (untyped || isName(type, "XObject"));
    if (isName(type, "Pattern")) {
      this.pattern(dict, path, depth + 1);
    }
    if (page || form) {
      this.resources(dict.getRaw("Resources"), `${path}/Resources`, depth + 1);
    }
    if (page || form) {
      const group = this.objectDictionary(
        dict.getRaw("Group"),
        `${path}/Group`
      );
      if (
        group &&
        isName(
          this.resolve(group.getRaw("S"), `${path}/Group/S`),
          "Transparency"
        )
      ) {
        this.colorSpace(group.getRaw("CS"), `${path}/Group/CS`, depth + 1);
      }
    }
    const shading = isName(type, "Shading");
    const image =
      stream &&
      isName(subtype, "Image") &&
      (untyped || isName(type, "XObject"));
    if (shading || image) {
      this.colorSpace(
        dict.getRaw("ColorSpace"),
        `${path}/ColorSpace`,
        depth + 1
      );
    }
    if (isName(type, "Catalog")) {
      this.structRoot(
        dict.getRaw("StructTreeRoot"),
        `${path}/StructTreeRoot`,
        depth + 1
      );
      const acroForm = this.objectDictionary(
        dict.getRaw("AcroForm"),
        `${path}/AcroForm`
      );
      if (acroForm) {
        this.resources(acroForm.getRaw("DR"), `${path}/AcroForm/DR`, depth + 1);
      }
    }
  }

  visit(raw, path, depth) {
    if (!this.take(path, depth)) {
      return;
    }
    if (this.objects.has(raw)) {
      return;
    }
    const value = this.resolve(raw, path);
    if (
      value === undefined &&
      raw instanceof Ref &&
      this.xref.getEntry(raw.num)
    ) {
      this.fileInventory.incomplete = true;
      this.noteFlags(path, null, "An active object could not be inspected.");
    }
    const stream = value instanceof BaseStream;
    const object = stream ? value.dict : value;
    if (!(object instanceof Dict) && !Array.isArray(object)) {
      return;
    }
    this.objects.add(raw);
    if (this.objects.has(object) && raw !== object) {
      return;
    }
    this.objects.add(object);
    const location =
      raw instanceof Ref ? `Objekt ${raw.num} ${raw.gen} R` : path;
    if (object instanceof Dict) {
      // Streams are not cached by XRef. Keep one dictionary per potential
      // owner so a direct child cannot reappear as a second file on fetch.
      if (
        stream &&
        object.objId &&
        (object.has("AF") || object.has("Resources"))
      ) {
        this.fileInventory.streamOwners.set(object.objId, object);
      }
      if (!stream && object.has("CharProcs")) {
        this.fileInventory.hasCharProcs = true;
      }
      if (!stream && object.has("EF")) {
        const type = this.resolve(object.getRaw("Type"), location);
        if (
          isName(type, "Filespec") ||
          (absent(type) && (object.has("F") || object.has("UF")))
        ) {
          this.fileInventory.entries.push({ raw, path: location });
        }
      }
      this.dictionary(object, stream, location, depth);
    }
    const entries = Array.isArray(object)
      ? object.entries()
      : object.getRawEntries();
    for (const [key, item] of entries) {
      if (this.remaining <= 0) {
        this.incomplete(
          location,
          "The PDF object inspection limit was reached."
        );
        break;
      }
      const part =
        typeof key === "string" ? `/${key.slice(0, 64)}` : `[${key}]`;
      this.visit(item, location + part, depth + 1);
    }
  }
}

function inspectPdfANamesAndFontFlags(xref, trusted) {
  const inspection = new NameInspection(xref);
  if (!trusted || xref.encrypt) {
    inspection.incomplete(
      "/Root",
      "The effective PDF objects could not be fully established."
    );
  } else {
    inspection.visit(xref.trailer.getRaw("Root"), "/Root", 0);
    const inventory = xref.getActiveObjectRefsForInspection(
      MAX_XREF_SLOTS,
      MAX_REFS
    );
    if (!inventory.complete) {
      inspection.incomplete(
        "/Root",
        "The effective PDF object inventory exceeded its inspection limit."
      );
    }
    for (const ref of inventory.refs) {
      if (inspection.remaining <= 0) {
        inspection.incomplete(
          "/Root",
          "The PDF object inspection limit was reached."
        );
        break;
      }
      inspection.visit(ref, "/Root", 0);
    }
  }
  return {
    names: { checks: [inspection.result], counts: inspection.counts },
    fontFlags: inspection.fontFlags,
    fileInventory: inspection.fileInventory,
    fontInventory: {
      descriptors: inspection.descriptors,
      incomplete: inspection.inventoryError,
    },
  };
}

export { inspectPdfANamesAndFontFlags };
