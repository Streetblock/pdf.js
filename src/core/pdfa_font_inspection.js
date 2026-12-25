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
  adobeCidUnicodeSupplement,
  readAdobeCidUnicodeTable,
  readPdfAUnicodeMap,
} from "./pdfa_unicode_inspection.js";
import {
  checkCidSystemInfo,
  checkCidTrueTypeRepertoire,
  checkFontRepertoire,
  checkNonSymbolicTrueTypeCmap,
  checkSymbolicTrueTypeCmap,
  checkSymbolicTrueTypeEncoding,
  checkTrueTypeEncoding,
  checkType1OutlineBounds,
  predefinedCidSystem,
  readTrueTypeMapping,
  readTrueTypeRepertoire,
  supportsCidRepertoire,
} from "../../packages/pdfa-validator/index.js";
import {
  checkGlyphWidth,
  GLYPH_WIDTH,
  type3Width,
} from "./pdfa_width_inspection.js";
import {
  checkPdfACMapWMode,
  inspectPdfAEncodingCMap,
  readPdfANamedEncodingCMap,
} from "./pdfa_encoding_inspection.js";
import {
  CIRCULAR_REF,
  Cmd,
  Dict,
  EOF,
  isName,
  Name,
  Ref,
} from "./primitives.js";
import { FontFlags, MacStandardGlyphOrdering } from "./fonts_utils.js";
import {
  getEncoding,
  StandardEncoding,
  SymbolSetEncoding,
  WinAnsiEncoding,
} from "./encodings.js";
import { getGlyphsUnicode, isAdobeGlyphName } from "./glyphlist.js";
import {
  inspectPdfAFontSubset,
  SUBSET_RULES,
} from "./pdfa_font_subset_inspection.js";
import { Lexer, Parser } from "./parser.js";
import {
  pdfAType1Width,
  readPdfACffProgram,
  readPdfAType1Encoding,
  readPdfAType1Glyphs,
  readPdfAType1Program,
} from "./pdfa_type1_inspection.js";
import {
  readPdfANativeTrueType,
  readPdfATrueType,
  sfntSignature,
  trueTypeGlyphCount,
} from "./pdfa_truetype_inspection.js";
import {
  resolvePdfAObject,
  UNREADABLE_PDF_A_OBJECT,
} from "./pdfa_object_inspection.js";
import { BaseStream } from "./base_stream.js";
import { decryptType1CharString } from "./type1_parser.js";
import { EvaluatorPreprocessor } from "./evaluator.js";
import { FlateStream } from "./flate_stream.js";
import { getStdFontMap } from "./standard_fonts.js";
import { inspectPdfAType1CharString } from "./pdfa_type1_charstring_inspection.js";
import { inspectPdfAType1Seac } from "./pdfa_type1_seac_inspection.js";
import { MissingDataException } from "./core_utils.js";
import { PdfARuleApplicability } from "./pdfa_rule_applicability.js";
import { readFlate } from "./pdfa_xref_inspection.js";
import { Stream } from "./stream.js";

const FONT_TYPE = "6.2.11.2-1";
const FONT_SUBTYPE = "6.2.11.2-2";
const BASE_FONT = "6.2.11.2-3";
const FIRST_CHAR = "6.2.11.2-4";
const LAST_CHAR = "6.2.11.2-5";
const WIDTHS = "6.2.11.2-6";
const PROGRAM_SUBTYPE = "6.2.11.2-7";
const CID_TO_GID = "6.2.11.3.2-1";
const DICTIONARY_RULES = [
  FONT_TYPE,
  FONT_SUBTYPE,
  BASE_FONT,
  FIRST_CHAR,
  LAST_CHAR,
  WIDTHS,
  PROGRAM_SUBTYPE,
  CID_TO_GID,
  ...SUBSET_RULES,
];
const CID_SYSTEM = "6.2.11.3.1-1";
const CID_LIMIT = "6.1.13-10";
const CMAP_EMBEDDED = "6.2.11.3.3-1";
const CMAP_WMODE = "6.2.11.3.3-2";
const WMODE_DOMAIN = "PDF-CMAP-WMODE";
const CMAP_REFERENCE = "6.2.11.3.3-3";
const CID_RULES = [
  CID_SYSTEM,
  CMAP_EMBEDDED,
  CMAP_WMODE,
  WMODE_DOMAIN,
  CMAP_REFERENCE,
];
const EMBEDDED = "6.2.11.4.1-1";
const REPERTOIRE = "PDF-FONT-REPERTOIRE";
const GLYPH = "6.2.11.4.1-2";
const TTF_CMAP = "6.2.11.6-1";
const TTF_ENCODING = "6.2.11.6-2";
const SYMBOLIC_ENCODING = "6.2.11.6-3";
const SYMBOLIC_CMAP = "6.2.11.6-4";
const TTF_RULES = [TTF_CMAP, TTF_ENCODING, SYMBOLIC_ENCODING, SYMBOLIC_CMAP];
const NOTDEF = "6.2.11.8-1";
const UNICODE = "6.2.11.7.2-1";
const UNICODE_VALUE = "6.2.11.7.2-2";
const UNICODE_RULES = [UNICODE, UNICODE_VALUE];
const FORBIDDEN_UNICODE_VALUES = ["\u0000", "\uFEFF", "\uFFFE"];
const ENCODING_RULES = [...CID_RULES, ...TTF_RULES];
const TEXT_RULES = [...ENCODING_RULES, NOTDEF, ...UNICODE_RULES];
const RULES = [EMBEDDED, GLYPH, GLYPH_WIDTH, ...TEXT_RULES];
const ALL_RULES = [...DICTIONARY_RULES, ...RULES];
const UNKNOWN = Symbol("unknown");
const RANK = { "not-applicable": 0, pass: 1, unknown: 2, fail: 3 };
const MAX_DEPTH = 32;
const MAX_VISITS = 8192;
const MAX_OPERATORS = 200_000;
const MAX_TYPE1_OPERATIONS = 2_000_000;
const MAX_GLYPHS = 500_000;
const MAX_BYTES = 4 * 1024 * 1024;
const TOTAL_BYTES = 16 * 1024 * 1024;
const UNICODE_BYTES = 2 * 1024 * 1024;
const MAX_USE_CMAP_DEPTH = 5;
const FONT_KEYS = ["FontFile", "FontFile2", "FontFile3"];
const PROGRAM_TYPES = new Set(["Type1C", "CIDFontType0C", "OpenType"]);
const SIMPLE_FONT_TYPES = new Set(["Type1", "MMType1", "Type3", "TrueType"]);
const UNICODE_ENCODINGS = new Set([
  "MacRomanEncoding",
  "MacExpertEncoding",
  "WinAnsiEncoding",
]);
// ISO 32000-1, 9.10.2: these tables together cover D.2 and D.5.
// MacRomanEncoding would also include /apple, a Mac OS addition (Table 115).
const ANNEX_D_NAMES = new Set([
  ...StandardEncoding,
  ...WinAnsiEncoding,
  ...SymbolSetEncoding,
]);
ANNEX_D_NAMES.delete("");

function absent(value) {
  return value === null || value === undefined;
}

function sameCidCollection(first, second) {
  return (
    first.registry === second?.registry && first.ordering === second?.ordering
  );
}

class PdfAFontInspection {
  constructor(xref, usedGlyphs, fetchBuiltInCMap) {
    this.xref = xref;
    this.usedGlyphs = usedGlyphs;
    this.fetchBuiltInCMap = fetchBuiltInCMap;
    this.checks = new Map();
    this.pageNodes = new Set();
    this.activeStreams = new Set();
    this.streams = { decoded: new Map(), remaining: TOTAL_BYTES };
    this.unicodeStreams = { decoded: new Map(), remaining: UNICODE_BYTES };
    this.unicodeMaps = new Map();
    this.encodingMaps = new Map();
    this.fontEncodings = new Map();
    this.namedEncodingMaps = new Map();
    this.cidUnicodeTables = new Map();
    this.type1Budget = { remaining: MAX_TYPE1_OPERATIONS };
    this.widthBudget = MAX_GLYPHS;
    this.subsetBudget = {
      decoded: new Map(),
      byRef: true,
      inputBytes: TOTAL_BYTES,
      remaining: TOTAL_BYTES,
      parseBytes: TOTAL_BYTES,
      glyphs: MAX_GLYPHS,
    };
    this.fonts = new Map();
    this.checkedDictionaries = new Set();
    this.cidLimit = new PdfARuleApplicability(
      [CID_LIMIT],
      "No embedded encoding CMap was used by a Type 0 font."
    );
    this.visits = 0;
    this.operators = 0;
    this.counts = { pages: 0, streams: 0, fonts: 0, glyphs: 0 };
  }

  note(id, status, location, detail) {
    if (RANK[status] > (RANK[this.checks.get(id)?.status] ?? -1)) {
      this.checks.set(id, { id, status, location, detail });
    }
  }

  unknown(path, detail, ids = ALL_RULES) {
    if (ids === ALL_RULES || ids === DICTIONARY_RULES) {
      this.cidLimit.unknown(path, detail);
    }
    for (const id of ids) {
      this.note(id, "unknown", path, detail);
    }
  }

  take(path, depth) {
    if (depth <= MAX_DEPTH && this.visits < MAX_VISITS) {
      this.visits++;
      return true;
    }
    this.unknown(path, "Font inspection reached its traversal limit.");
    return false;
  }

  resolve(raw) {
    if (!(raw instanceof Ref)) {
      return raw === CIRCULAR_REF ? UNKNOWN : raw;
    }
    try {
      const entry = this.xref.getEntry(raw.num);
      if (!entry || (entry.uncompressed ? entry.gen : 0) !== raw.gen) {
        return UNKNOWN;
      }
      const value = this.xref.fetch(raw);
      return absent(value) || value === CIRCULAR_REF ? UNKNOWN : value;
    } catch (error) {
      if (error instanceof MissingDataException) {
        throw error;
      }
      return UNKNOWN;
    }
  }

  field(dict, key) {
    return this.resolve(dict.getRaw(key));
  }

  async bytes(stream, budget = this.streams) {
    if (
      !(stream instanceof BaseStream) ||
      !absent(this.field(stream.dict, "F"))
    ) {
      return null;
    }
    // XRef may return a new stream object for each use of the same ref.
    const key = budget.byRef ? stream.dict.objId || stream : stream;
    if (budget.decoded.has(key)) {
      return budget.decoded.get(key);
    }
    let result = null;
    const limit = Math.min(MAX_BYTES, budget.remaining);
    const source = stream instanceof FlateStream ? stream.stream : stream;
    if (limit > 0 && source instanceof Stream && source.length <= MAX_BYTES) {
      if (budget.byRef) {
        if (source.length > budget.inputBytes) {
          return null;
        }
        budget.inputBytes -= source.length;
      }
      try {
        if (stream instanceof FlateStream) {
          if (typeof DecompressionStream === "function") {
            result = await readFlate(
              source.getByteRange(source.start, source.end),
              limit
            );
          }
        } else if (source.length <= limit) {
          result = source.getByteRange(source.start, source.end);
        }
      } catch (error) {
        if (error instanceof MissingDataException) {
          throw error;
        }
      }
    }
    if (result) {
      budget.remaining -= result.length;
      if (budget === this.streams) {
        this.counts.streams++;
      }
    }
    if (!result && budget.byRef && stream instanceof FlateStream) {
      // Inflation can hit the output limit before returning any result.
      budget.remaining -= limit;
    }
    budget.decoded.set(key, result);
    return result;
  }

  usesSupportedFilter(stream) {
    let filter = this.field(stream.dict, "Filter");
    if (Array.isArray(filter) && filter.length <= 1) {
      filter = this.resolve(filter[0]);
    }
    return stream instanceof FlateStream
      ? isName(filter, "FlateDecode") || isName(filter, "Fl")
      : absent(filter);
  }

  fontResource(resources, group, name) {
    if (!(resources instanceof Dict) || !(name instanceof Name)) {
      return UNKNOWN;
    }
    const dictionary = this.field(resources, group);
    return dictionary instanceof Dict
      ? this.field(dictionary, name.name)
      : UNKNOWN;
  }

  async page(raw, inherited, path, depth) {
    if (!this.take(path, depth)) {
      return;
    }
    const node = this.resolve(raw);
    if (!(node instanceof Dict) || this.pageNodes.has(node)) {
      this.unknown(path, "The page tree is incomplete or cyclic.");
      return;
    }
    this.pageNodes.add(node);
    const resourceEntry = node.getRaw("Resources");
    const resources = absent(resourceEntry)
      ? inherited
      : this.resolve(resourceEntry);
    const type = this.field(node, "Type");
    if (isName(type, "Pages")) {
      const kids = this.field(node, "Kids");
      if (!Array.isArray(kids)) {
        this.unknown(path, "The page-tree child list is unreadable.");
        return;
      }
      for (let i = 0; i < kids.length; i++) {
        if (this.visits >= MAX_VISITS) {
          this.unknown(path, "The remaining pages were not inspected.");
          return;
        }
        await this.page(
          kids[i],
          resources,
          path + "/Kids[" + i + "]",
          depth + 1
        );
      }
      return;
    }
    if (!isName(type, "Page")) {
      this.unknown(
        path,
        "The page-tree node type is unreadable or unsupported."
      );
      return;
    }
    this.counts.pages++;
    const pagePath = "/Page[" + this.counts.pages + "]";
    const annotations = this.field(node, "Annots");
    if (!absent(annotations)) {
      if (
        !Array.isArray(annotations) ||
        annotations.length > MAX_VISITS ||
        annotations.some(rawAnnotation => {
          const annotation = this.resolve(rawAnnotation);
          return (
            !(annotation instanceof Dict) ||
            !absent(annotation.getRaw("AP")) ||
            isName(this.field(annotation, "Subtype"), "Widget") ||
            isName(this.field(annotation, "Subtype"), "FreeText")
          );
        })
      ) {
        this.unknown(
          pagePath + "/Annots",
          "Fonts in annotation appearances are outside this inspection."
        );
      }
    }
    const contents = this.field(node, "Contents");
    if (absent(contents)) {
      return;
    }
    const streams = Array.isArray(contents) ? contents : [contents];
    if (streams.length > MAX_VISITS) {
      this.unknown(pagePath + "/Contents", "Too many page content streams.");
      return;
    }
    const parts = [];
    let length = 0;
    for (const stream of streams) {
      const part = await this.bytes(this.resolve(stream));
      if (!part || length + part.length > MAX_BYTES) {
        this.unknown(
          pagePath + "/Contents",
          "The complete page content could not be read."
        );
        return;
      }
      parts.push(part);
      length += part.length;
    }
    // The graphics state and token stream are shared by all parts of a page.
    const bytes = parts.length === 1 ? parts[0] : new Uint8Array(length);
    if (parts.length > 1) {
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
      }
    }
    await this.content(
      bytes,
      resources,
      { font: null, mode: 0, pageResources: resources },
      pagePath + "/Contents",
      0
    );
  }

  async nestedContent(stream, resources, state, path, depth) {
    if (!this.take(path, depth) || this.activeStreams.has(stream)) {
      this.unknown(
        path,
        "A cyclic or limited content stream was not inspected."
      );
      return;
    }
    const bytes = await this.bytes(stream);
    if (!bytes) {
      this.unknown(path, "An invoked content stream could not be read.");
      return;
    }
    this.activeStreams.add(stream);
    try {
      await this.content(bytes, resources, { ...state }, path, depth);
    } finally {
      this.activeStreams.delete(stream);
    }
  }

  async content(bytes, resources, state, path, depth) {
    if (!bytes.length) {
      return;
    }
    const stack = [];
    const args = [];
    let inText = false;
    try {
      // Use the PDF lexer, not renderer operator lists: font fallback and
      // preprocessor recovery can conceal malformed or missing source data.
      const parser = new Parser({
        lexer: new Lexer(new Stream(bytes)),
        xref: null,
      });
      while (parser.buf1 !== EOF) {
        if (++this.operators > MAX_OPERATORS) {
          this.unknown(path, "The content operation limit was exceeded.");
          return;
        }
        // Inline-image terminators require a separate boundary audit.
        if (parser.buf1 instanceof Cmd && parser.buf1.cmd === "BI") {
          this.unknown(
            path,
            "The content after an inline image was not inspected."
          );
          return;
        }
        const token = parser.getObj();
        if (!(token instanceof Cmd)) {
          if (token instanceof Ref || args.length >= 33) {
            throw new Error("Invalid content operands");
          }
          args.push(token);
          continue;
        }
        const op = token.cmd;
        const spec = EvaluatorPreprocessor.opMap[op];
        if (
          !spec ||
          (spec.variableArgs
            ? args.length > spec.numArgs
            : args.length !== spec.numArgs)
        ) {
          throw new Error("Unknown or invalid content operation");
        }
        switch (op) {
          case "q":
            if (stack.length >= MAX_DEPTH) {
              throw new Error("Graphics stack limit");
            }
            stack.push({ ...state });
            break;
          case "Q":
            if (!stack.length) {
              throw new Error("Invalid graphics state");
            }
            state = stack.pop();
            break;
          case "BT":
          case "ET":
            if (inText === (op === "BT")) {
              throw new Error("Invalid text boundary");
            }
            inText = op === "BT";
            break;
          case "Tf":
            state.font =
              args[0] instanceof Name && Number.isFinite(args[1])
                ? this.fontResource(resources, "Font", args[0])
                : UNKNOWN;
            break;
          case "Tr":
            state.mode =
              Number.isInteger(args[0]) && args[0] >= 0 && args[0] <= 7
                ? args[0]
                : UNKNOWN;
            break;
          case "gs": {
            const gs = this.fontResource(resources, "ExtGState", args[0]);
            if (!(gs instanceof Dict)) {
              state.font = UNKNOWN;
              this.unknown(
                path + "/gs",
                "An external graphics state may introduce an uninspected font or soft mask."
              );
              break;
            }
            const selection = this.field(gs, "Font");
            if (!absent(selection)) {
              state.font =
                Array.isArray(selection) &&
                selection.length === 2 &&
                Number.isFinite(selection[1])
                  ? this.resolve(selection[0])
                  : UNKNOWN;
            }
            const mask = this.field(gs, "SMask");
            if (!absent(mask) && !isName(mask, "None")) {
              this.unknown(
                path + "/gs",
                "Font use in a soft mask is outside this inspection."
              );
            }
            break;
          }
          case "Do": {
            const xobject = this.fontResource(resources, "XObject", args[0]);
            const subtype =
              xobject instanceof BaseStream &&
              this.field(xobject.dict, "Subtype");
            if (isName(subtype, "Form") && absent(xobject.dict.getRaw("Ref"))) {
              const entry = xobject.dict.getRaw("Resources");
              const formResources = absent(entry)
                ? state.pageResources
                : this.resolve(entry);
              await this.nestedContent(
                xobject,
                formResources,
                state,
                path + "/Do",
                depth + 1
              );
            } else if (!isName(subtype, "Image")) {
              this.unknown(
                path + "/Do",
                "An invoked XObject could not be inspected for font use."
              );
            }
            break;
          }
          case "SCN":
          case "scn":
            if (args.at(-1) instanceof Name) {
              this.unknown(
                path + "/Pattern",
                "Font use in a tiling pattern is outside this inspection."
              );
            }
            break;
          case "Tj":
          case "TJ":
          case "'":
          case '"': {
            const text = args.at(-1);
            const strings =
              op === "TJ" && Array.isArray(text)
                ? text.filter(item => typeof item === "string")
                : [text];
            if (
              !inText ||
              (op === "TJ" &&
                (!Array.isArray(text) ||
                  text.some(
                    item => typeof item !== "string" && !Number.isFinite(item)
                  ))) ||
              strings.some(item => typeof item !== "string")
            ) {
              throw new Error("Invalid text showing operation");
            }
            // Text showing selects a font even for an empty string or Tr 3.
            // Merely declaring a resource or setting Tf does not use it.
            await this.checkFontDictionary(state.font, path + "/" + op);
            if (strings.some(item => item.length > 0)) {
              await this.show(strings, state, path + "/" + op, depth);
            }
            break;
          }
        }
        args.length = 0;
      }
      if (args.length || inText || stack.length) {
        this.unknown(
          path,
          "The content stream has unfinished text or graphics state."
        );
      }
    } catch (error) {
      if (error instanceof MissingDataException) {
        throw error;
      }
      this.unknown(
        path,
        "A content stream could not be fully parsed for font use."
      );
    }
  }

  encoding(font) {
    const value = resolvePdfAObject(this.xref, font.getRaw("Encoding"));
    const base =
      value instanceof Dict
        ? resolvePdfAObject(this.xref, value.getRaw("BaseEncoding"))
        : value;
    // A broken mapping must not erase a proven violation in the dictionary.
    const evidence = {
      hasEncoding:
        value === UNREADABLE_PDF_A_OBJECT ? undefined : !absent(value),
    };
    if (base === UNREADABLE_PDF_A_OBJECT) {
      return { mapping: null, evidence };
    }
    const baseName = base instanceof Name ? base.name : null;
    evidence.baseEncoding = baseName;
    const table = baseName ? getEncoding(baseName) : null;
    const names = table?.slice() ?? [];
    const differencesByCode = new Set();
    const dictionary = value instanceof Dict;
    const nativeEncoding = absent(value);
    const mapping = {
      names,
      predefined: UNICODE_ENCODINGS.has(baseName),
      differencesByCode,
      dictionary,
      nativeEncoding,
      implicitBase: absent(base) && (dictionary || nativeEncoding),
      standardDifferences: true,
      baseName,
    };
    const differences = dictionary
      ? resolvePdfAObject(this.xref, value.getRaw("Differences"))
      : null;
    if (absent(differences)) {
      evidence.hasDifferences = false;
      return { mapping, evidence };
    }
    if (!Array.isArray(differences)) {
      return { mapping: null, evidence };
    }
    evidence.hasDifferences = true;
    if (differences.length > 1024) {
      return { mapping: null, evidence };
    }
    let code = -1;
    let expectingName = false;
    let complete = true;
    for (const raw of differences) {
      const entry = this.resolve(raw);
      if (Number.isInteger(entry) && entry >= 0 && entry <= 255) {
        if (expectingName) {
          mapping.standardDifferences = false;
        }
        expectingName = true;
        code = entry;
        continue;
      }
      if (!(entry instanceof Name)) {
        complete = false;
        code = -1;
        continue;
      }
      expectingName = false;
      if (differencesByCode.has(code) || !ANNEX_D_NAMES.has(entry.name)) {
        mapping.standardDifferences = false;
      }
      // 6.2.11.6-2 covers every declared name, including unused or
      // superseded /.notdef entries. Only show() checks actual use.
      if (!isAdobeGlyphName(entry.name)) {
        evidence.allNamesInGlyphList = false;
      }
      if (code < 0 || code > 255) {
        complete = false;
        continue;
      }
      differencesByCode.add(code);
      names[code++] = entry.name;
    }
    if (expectingName) {
      mapping.standardDifferences = false;
    }
    if (complete) {
      evidence.allNamesInGlyphList ??= true;
    }
    return { mapping: complete ? mapping : null, evidence };
  }

  cidSystemInfo(dict) {
    if (!(dict instanceof Dict)) {
      return UNKNOWN;
    }
    const system = this.field(dict, "CIDSystemInfo");
    if (absent(system)) {
      return null;
    }
    if (!(system instanceof Dict)) {
      return UNKNOWN;
    }
    const registry = this.field(system, "Registry");
    const ordering = this.field(system, "Ordering");
    const supplement = this.field(system, "Supplement");
    return typeof registry === "string" && typeof ordering === "string"
      ? { registry, ordering, supplement }
      : UNKNOWN;
  }

  namedEncoding(name) {
    // Unknown names come from the PDF. Cache the resolved built-ins only.
    if (this.namedEncodingMaps.has(name)) {
      return this.namedEncodingMaps.get(name);
    }
    return readPdfANamedEncodingCMap(name, this.fetchBuiltInCMap).then(map => {
      if (map) {
        this.namedEncodingMaps.set(name, map);
      }
      return map;
    });
  }

  cidUnicodeTable(ordering) {
    if (!this.cidUnicodeTables.has(ordering)) {
      this.cidUnicodeTables.set(
        ordering,
        readAdobeCidUnicodeTable(ordering, this.fetchBuiltInCMap)
      );
    }
    return this.cidUnicodeTables.get(ordering);
  }

  supportedEncodingParams(stream) {
    if (!absent(this.field(stream.dict, "DP"))) {
      return false;
    }
    let params = this.field(stream.dict, "DecodeParms");
    if (Array.isArray(params) && params.length === 1) {
      params = this.resolve(params[0]);
    }
    if (absent(params)) {
      return true;
    }
    if (!(stream instanceof FlateStream) || !(params instanceof Dict)) {
      return false;
    }
    const predictor = this.field(params, "Predictor");
    return absent(predictor) || predictor === 1;
  }

  async cmap(stream, encodingPath = null, ancestors = new Set()) {
    if (
      !(stream instanceof BaseStream) ||
      !(stream.dict instanceof Dict) ||
      ancestors.size > MAX_USE_CMAP_DEPTH
    ) {
      return null;
    }
    // XRef may fetch a fresh stream instance each time. Use the original
    // object identity to detect cycles and reuse verified shared parents.
    const identity = stream.dict.objId || stream;
    if (ancestors.has(identity)) {
      return null;
    }
    const isEncoding = encodingPath !== null;
    const cache = isEncoding ? this.encodingMaps : this.unicodeMaps;
    if (cache.has(identity)) {
      const cached = cache.get(identity);
      return cached && ancestors.size + cached.depth <= MAX_USE_CMAP_DEPTH
        ? cached
        : null;
    }
    const parentStream = this.field(stream.dict, "UseCMap");
    let parent = null;
    let parentName = null;
    if (parentStream instanceof Name && isEncoding) {
      const { name } = parentStream;
      const map = await this.namedEncoding(name);
      if (map && ancestors.size < MAX_USE_CMAP_DEPTH) {
        parent = { map, depth: 0 };
      }
      parentName = name;
    } else if (!absent(parentStream)) {
      ancestors.add(identity);
      parent = await this.cmap(
        parentStream,
        isEncoding ? encodingPath + "/UseCMap" : null,
        ancestors
      );
      if (parent) {
        const name = resolvePdfAObject(
          this.xref,
          parentStream.dict.getRaw("CMapName")
        );
        if (name instanceof Name) {
          parentName = name.name;
        } else if (!absent(name)) {
          parent = null;
        }
      }
    }
    const missingParent = !absent(parentStream) && !parent;
    if (cache.size >= MAX_VISITS || (!isEncoding && missingParent)) {
      return null;
    }

    // A renderer may substitute raw bytes for an unsupported filter. Only
    // inspect unfiltered or verified Flate data under the CMap byte budget.
    const bytes =
      this.usesSupportedFilter(stream) &&
      (!isEncoding || this.supportedEncodingParams(stream)) &&
      (await this.bytes(stream, this.unicodeStreams));
    let map;
    if (bytes && isEncoding) {
      const finding = inspectPdfAEncodingCMap(bytes, parent?.map, parentName);
      this.note(CID_LIMIT, finding.status, encodingPath, finding.detail);
      if (missingParent) {
        // The failure to resolve a base can depend on the traversal path.
        // Do not cache it for a later, shallower use of this stream.
        return null;
      }
      map = finding.map;
    } else if (bytes) {
      map = readPdfAUnicodeMap(bytes, parent?.map, parentName);
    }
    const result = map ? { map, depth: parent ? parent.depth + 1 : 0 } : null;
    if (result && isEncoding) {
      const system = this.cidSystemInfo(stream.dict);
      const inherited = parent?.cidSystem;
      const { declaredCidSystem } = map;
      result.cidDeclarationUnverified =
        parent?.cidDeclarationUnverified ||
        declaredCidSystem === null ||
        (declaredCidSystem &&
          (!sameCidCollection(declaredCidSystem, system) ||
            declaredCidSystem.supplement !== system.supplement));
      result.cidSystem =
        system === UNKNOWN ||
        inherited === UNKNOWN ||
        (system && inherited && !sameCidCollection(system, inherited))
          ? UNKNOWN
          : (system ?? inherited);
    }
    cache.set(identity, result);
    return result;
  }

  async unicodeInfo(font, cidSystem, width) {
    const needsExplicitMap =
      cidSystem &&
      cidSystem !== UNKNOWN &&
      (cidSystem.registry !== "Adobe" ||
        adobeCidUnicodeSupplement(cidSystem.ordering) === undefined);
    const stream = resolvePdfAObject(this.xref, font.getRaw("ToUnicode"));
    if (absent(stream)) {
      return { map: null, needsExplicitMap };
    }
    const result = await this.cmap(stream);
    if (
      !result ||
      (width && result.map.codespaces.some(space => space.length !== width))
    ) {
      return null;
    }
    return { map: result.map, needsExplicitMap };
  }

  checkCidEncoding(encoding, cidSystem, encodingMap, path) {
    const named = encoding instanceof Name;
    if (
      !named &&
      !(encoding instanceof BaseStream && encoding.dict instanceof Dict)
    ) {
      this.unknown(
        path,
        "The Type 0 Encoding could not be resolved.",
        CID_RULES
      );
      return;
    }

    // Compare the actual dictionaries, independently of inherited mappings
    // and of the renderer's ability to recover text from a nonstandard name.
    const system = named
      ? predefinedCidSystem(encoding.name)
      : this.cidSystemInfo(encoding.dict);
    const status =
      isName(encoding, "Identity-H") || isName(encoding, "Identity-V")
        ? "pass"
        : checkCidSystemInfo(cidSystem, system);
    this.note(
      CID_SYSTEM,
      status,
      path,
      {
        pass: "The Type 0 Encoding and descendant CID collection are compatible.",
        fail: "The Type 0 Encoding or CIDFont lacks matching CIDSystemInfo or has an incompatible supplement.",
        unknown: "The Type 0 CIDSystemInfo entries could not be compared.",
      }[status]
    );
    if (named) {
      this.note(
        CMAP_EMBEDDED,
        system ? "pass" : "fail",
        path,
        system
          ? "The Type 0 Encoding names a predefined CMap."
          : "The Type 0 Encoding names a non-predefined CMap without embedding it."
      );
      return;
    }

    const { dict } = encoding;
    const { domain, agreement } = checkPdfACMapWMode(
      encodingMap,
      this.field(dict, "WMode")
    );
    this.note(
      CMAP_WMODE,
      agreement,
      path + "/Encoding/WMode",
      {
        pass: "The Encoding CMap dictionary and stream agree on WMode.",
        fail: "The dictionary must specify the same integer WMode as the embedded CMap.",
        unknown:
          "The original Encoding CMap writing modes could not be compared.",
      }[agreement]
    );
    this.note(
      WMODE_DOMAIN,
      domain,
      path + "/Encoding/WMode",
      {
        pass: "Both writing modes are in the permitted range.",
        fail: "The Encoding CMap writing mode must be 0 (horizontal) or 1 (vertical).",
        unknown:
          "The range of the original WMode values could not be confirmed.",
      }[domain]
    );
    const external = this.field(dict, "F");
    const verified =
      absent(external) &&
      encodingMap?.name &&
      isName(this.field(dict, "CMapName"), encodingMap.name) &&
      isName(this.field(dict, "Type"), "CMap");
    if (typeof external === "string" || external instanceof Dict) {
      this.note(
        CMAP_EMBEDDED,
        "fail",
        path,
        "The Encoding CMap uses an external file."
      );
    } else if (verified) {
      this.note(
        CMAP_EMBEDDED,
        "pass",
        path,
        "The Encoding CMap is embedded in the PDF."
      );
    } else {
      this.unknown(path, "The embedded Encoding CMap could not be verified.", [
        CMAP_EMBEDDED,
      ]);
    }

    // Only the Encoding CMap's UseCMap is relevant here. A ToUnicode map
    // can separately inherit mappings without being a font Encoding.
    const parent = this.field(dict, "UseCMap");
    if (absent(parent) && encodingMap) {
      return;
    }
    const name =
      parent instanceof BaseStream && parent.dict instanceof Dict
        ? this.field(parent.dict, "CMapName")
        : parent;
    if (name instanceof Name && !predefinedCidSystem(name.name)) {
      this.note(
        CMAP_REFERENCE,
        "fail",
        path,
        "The Encoding CMap references a non-predefined base CMap."
      );
    } else if (parent instanceof Name && encodingMap) {
      this.note(
        CMAP_REFERENCE,
        "pass",
        path,
        "The Encoding CMap references a predefined base CMap."
      );
    } else {
      // An arbitrary parent stream bearing a predefined name need not be
      // equivalent to that predefined CMap.
      this.unknown(path, "The Encoding CMap's base could not be verified.", [
        CMAP_REFERENCE,
      ]);
    }
  }

  dictionaryCheck(id, path, valid, detail) {
    if (valid === UNKNOWN) {
      this.unknown(path, "The original font entry could not be resolved.", [
        id,
      ]);
    } else {
      this.note(id, valid ? "pass" : "fail", path, detail);
    }
  }

  checkWidths(font, path, standard) {
    const first = this.field(font, "FirstChar");
    const last = this.field(font, "LastChar");
    const widths = this.field(font, "Widths");
    const optional =
      standard && absent(first) && absent(last) && absent(widths);
    const code = value =>
      value === UNKNOWN
        ? UNKNOWN
        : optional || (Number.isInteger(value) && value >= 0 && value <= 255);
    this.dictionaryCheck(
      FIRST_CHAR,
      path + "/FirstChar",
      code(first),
      "FirstChar must be a one-byte character code unless the standard 14 exception applies."
    );
    this.dictionaryCheck(
      LAST_CHAR,
      path + "/LastChar",
      code(last),
      "LastChar must be a one-byte character code unless the standard 14 exception applies."
    );
    let valid = optional;
    if (!optional && [first, last, widths].includes(UNKNOWN)) {
      valid = UNKNOWN;
    } else if (
      Array.isArray(widths) &&
      code(first) &&
      code(last) &&
      last >= first &&
      widths.length === last - first + 1
    ) {
      valid = true;
      // The one-byte bounds above limit this to 256 entries.
      for (const raw of widths) {
        const width = this.resolve(raw);
        if (width === UNKNOWN) {
          valid = UNKNOWN;
        } else if (!Number.isFinite(width)) {
          valid = false;
          break;
        }
      }
    }
    this.dictionaryCheck(
      WIDTHS,
      path + "/Widths",
      valid,
      "Widths must contain one number per code from FirstChar through LastChar unless the standard 14 exception applies."
    );
  }

  checkProgramEntries(font, path, cidType2) {
    const descriptor = this.field(font, "FontDescriptor");
    const location = path + "/FontDescriptor";
    if (!absent(descriptor) && !(descriptor instanceof Dict)) {
      this.unknown(
        location,
        "The original font descriptor cannot be inspected.",
        cidType2 ? [PROGRAM_SUBTYPE, CID_TO_GID] : [PROGRAM_SUBTYPE]
      );
      return;
    }
    let embedded = false;
    if (descriptor instanceof Dict) {
      for (const key of FONT_KEYS) {
        const program = this.field(descriptor, key);
        if (absent(program)) {
          continue;
        }
        const filePath = location + "/" + key;
        if (
          !(program instanceof BaseStream) ||
          !(program.dict instanceof Dict)
        ) {
          this.unknown(
            filePath,
            "The font program stream could not be inspected.",
            cidType2 ? [PROGRAM_SUBTYPE, CID_TO_GID] : [PROGRAM_SUBTYPE]
          );
          continue;
        }
        embedded = true;
        const subtype = this.field(program.dict, "Subtype");
        this.dictionaryCheck(
          PROGRAM_SUBTYPE,
          filePath + "/Subtype",
          subtype === UNKNOWN
            ? UNKNOWN
            : absent(subtype) ||
                (subtype instanceof Name && PROGRAM_TYPES.has(subtype.name)),
          "A font file Subtype, if present, must be Type1C, CIDFontType0C or OpenType."
        );
      }
    }
    if (!embedded) {
      this.note(
        PROGRAM_SUBTYPE,
        "pass",
        location,
        "No font file subtype is declared."
      );
    } else if (cidType2) {
      const map = this.field(font, "CIDToGIDMap");
      this.dictionaryCheck(
        CID_TO_GID,
        path + "/CIDToGIDMap",
        map === UNKNOWN
          ? UNKNOWN
          : isName(map, "Identity") || map instanceof BaseStream,
        "An embedded CIDFontType2 requires an explicit /Identity name or a CIDToGIDMap stream."
      );
    }
  }

  async checkFontDictionary(font, path, descendant = false) {
    if (
      !(font instanceof Dict) ||
      this.checkedDictionaries.size >= MAX_VISITS
    ) {
      this.unknown(
        path,
        "The used font dictionary could not be inspected.",
        DICTIONARY_RULES
      );
      return;
    }
    const subtype = this.field(font, "Subtype");
    const simple =
      subtype instanceof Name && SIMPLE_FONT_TYPES.has(subtype.name);
    const composite = isName(subtype, "Type0");
    const cidType2 = isName(subtype, "CIDFontType2");
    // Check the role before deduplication: using a descendant directly as
    // a simple font must not be hidden by an earlier valid Type 0 use.
    const correctRole = descendant
      ? cidType2 || isName(subtype, "CIDFontType0")
      : simple || composite;
    // CMapFile here is the embedded character-code-to-CID program. Neither
    // /ToUnicode nor a named /Encoding (including Identity-H/V) supplies one.
    // Detect the stream even if decoding it or resolving the CIDFont fails.
    if (!descendant && composite && !this.fontEncodings.has(font)) {
      const encoding = this.field(font, "Encoding");
      const location = path + "/Encoding";
      let result = null;
      if (encoding instanceof BaseStream) {
        this.cidLimit.present(
          location,
          "A used Type 0 font selects an embedded encoding CMap."
        );
        result = await this.cmap(encoding, location);
        if (!result) {
          this.cidLimit.unknown(
            location,
            "The Encoding CMap or its base could not be fully inspected."
          );
        }
      } else if (!(encoding instanceof Name)) {
        this.cidLimit.unknown(
          location,
          "The Type 0 encoding could not be identified."
        );
      }
      this.fontEncodings.set(font, result);
    } else if (!descendant && !correctRole) {
      this.cidLimit.unknown(
        path + "/Subtype",
        "The used font subtype could not be established."
      );
    }
    this.dictionaryCheck(
      FONT_SUBTYPE,
      path + "/Subtype",
      subtype === UNKNOWN ? UNKNOWN : correctRole,
      "The font Subtype must be a permitted name for this font dictionary."
    );
    if (this.checkedDictionaries.has(font)) {
      return;
    }
    this.checkedDictionaries.add(font);
    const type = this.field(font, "Type");
    this.dictionaryCheck(
      FONT_TYPE,
      path + "/Type",
      type === UNKNOWN ? UNKNOWN : isName(type, "Font"),
      "The font Type must be /Font."
    );
    const base = this.field(font, "BaseFont");
    if (!isName(subtype, "Type3")) {
      this.dictionaryCheck(
        BASE_FONT,
        path + "/BaseFont",
        base === UNKNOWN || subtype === UNKNOWN
          ? UNKNOWN
          : base instanceof Name && !!base.name,
        "Every font except Type 3 requires a BaseFont name."
      );
    }
    if (subtype === UNKNOWN) {
      this.unknown(path, "The font subtype is unresolved.", [
        FIRST_CHAR,
        LAST_CHAR,
        WIDTHS,
        CID_TO_GID,
        ...SUBSET_RULES,
      ]);
    } else if (simple) {
      // Only canonical Type 1 names qualify. The renderer also substitutes
      // aliases such as Arial and strips subset prefixes; neither is evidence.
      const standard =
        isName(subtype, "Type1") &&
        base instanceof Name &&
        getStdFontMap()[base.name] === base.name;
      if (isName(subtype, "Type1") && base === UNKNOWN) {
        this.unknown(
          path,
          "The standard font exception cannot be determined.",
          [FIRST_CHAR, LAST_CHAR, WIDTHS]
        );
      } else {
        this.checkWidths(font, path, standard);
      }
    }
    this.checkProgramEntries(font, path, cidType2);
    await inspectPdfAFontSubset(this, font, path);
    if (composite && !descendant) {
      const children = this.field(font, "DescendantFonts");
      const childPath = path + "/DescendantFonts";
      if (Array.isArray(children) && children.length === 1) {
        await this.checkFontDictionary(
          this.resolve(children[0]),
          childPath + "[0]",
          true
        );
      } else {
        this.unknown(
          childPath,
          "A unique descendant font could not be established.",
          [
            FONT_TYPE,
            FONT_SUBTYPE,
            BASE_FONT,
            PROGRAM_SUBTYPE,
            CID_TO_GID,
            SUBSET_RULES[1],
          ]
        );
      }
    }
  }

  async fontInfo(font, path) {
    const type = this.field(font, "Subtype");
    const composite = isName(type, "Type0");
    const simple = type instanceof Name && SIMPLE_FONT_TYPES.has(type.name);
    let target = font,
      identity = false,
      encodingMap = null,
      cidMap = UNKNOWN,
      encodingInfo = null,
      encodingEvidence = null,
      cidSystem = null,
      cidSystemConflict = false,
      cidUnicode = null,
      cidUnicodeComplete = false;
    if (composite) {
      const descendants = this.field(font, "DescendantFonts");
      target =
        Array.isArray(descendants) && descendants.length === 1
          ? this.resolve(descendants[0])
          : UNKNOWN;
      const encoding = this.field(font, "Encoding");
      identity =
        isName(encoding, "Identity-H") || isName(encoding, "Identity-V");
      cidSystem = this.cidSystemInfo(target);
      let encodingSystem = null;
      let cidDeclarationUnverified = false;
      if (!identity && encoding instanceof Name) {
        encodingMap = await this.namedEncoding(encoding.name);
      } else if (encoding instanceof BaseStream) {
        const result = this.fontEncodings.get(font);
        encodingMap = result?.map ?? null;
        encodingSystem = result?.cidSystem ?? null;
        cidDeclarationUnverified = result?.cidDeclarationUnverified ?? false;
      }
      this.checkCidEncoding(encoding, cidSystem, encodingMap, path);
      const namedOrdering = encodingMap?.ordering;
      cidSystemConflict =
        encodingSystem === UNKNOWN ||
        (encodingSystem && !sameCidCollection(encodingSystem, cidSystem)) ||
        (namedOrdering &&
          (cidSystem?.registry !== "Adobe" ||
            cidSystem.ordering !== namedOrdering));
      // ISO 32000-1, 9.10.2: resolve real CIDs in the matching Adobe
      // collection. Identity mappings use the descendant's CIDSystemInfo.
      const supplement =
        cidSystem?.registry === "Adobe" &&
        adobeCidUnicodeSupplement(cidSystem.ordering);
      if (
        !cidSystemConflict &&
        !cidDeclarationUnverified &&
        (identity || namedOrdering || encodingSystem) &&
        Number.isInteger(supplement) &&
        Number.isInteger(cidSystem.supplement) &&
        cidSystem.supplement >= 0
      ) {
        cidUnicode = await this.cidUnicodeTable(cidSystem.ordering);
        cidUnicodeComplete = cidSystem.supplement <= supplement;
      }
      if (
        (identity || encodingMap) &&
        target instanceof Dict &&
        isName(this.field(target, "Subtype"), "CIDFontType2")
      ) {
        const map = this.field(target, "CIDToGIDMap");
        if (isName(map, "Identity")) {
          cidMap = null;
        } else if (map instanceof BaseStream) {
          const bytes = await this.bytes(map);
          if (bytes?.length && bytes.length % 2 === 0) {
            cidMap = new DataView(
              bytes.buffer,
              bytes.byteOffset,
              bytes.byteLength
            );
          }
        }
      }
    } else if (simple) {
      ({ mapping: encodingInfo, evidence: encodingEvidence } =
        this.encoding(font));
    }
    let unicode = null;
    if (simple) {
      unicode = await this.unicodeInfo(font, null, 1);
    } else if (identity || encodingMap) {
      unicode = await this.unicodeInfo(
        font,
        cidSystemConflict ? null : cidSystem,
        identity ? 2 : 0
      );
    }
    const descriptor =
      isName(type, "TrueType") && this.field(font, "FontDescriptor");
    const flags = descriptor instanceof Dict && this.field(descriptor, "Flags");
    // ISO 32000-1, 9.6.6.4 selects the mapping by the Symbolic bit.
    // Neither an unset Nonsymbolic bit nor a conflicting one overrides it.
    // A missing or unreadable Flags entry is different from the number 0.
    const flagsKnown =
      Number.isInteger(flags) && flags >= 0 && flags <= 0xffffffff;
    const symbolic = flagsKnown && !!(flags & FontFlags.Symbolic);
    const nonSymbolic = flagsKnown && !symbolic;
    const type1 = isName(type, "Type1") || isName(type, "MMType1");
    const usesNativeType1 = type1 && encodingInfo?.implicitBase;
    const usesNativeTrueType =
      nonSymbolic &&
      encodingInfo &&
      (encodingInfo.nativeEncoding ||
        (encodingInfo.dictionary &&
          (encodingInfo.implicitBase ||
            encodingInfo.baseName === "MacRomanEncoding" ||
            encodingInfo.baseName === "WinAnsiEncoding")));
    return {
      type,
      target,
      identity,
      encodingMap,
      cidMap,
      encodingInfo,
      encodingEvidence,
      unicode,
      cidSystemConflict,
      cidUnicode,
      cidUnicodeComplete,
      nonSymbolic,
      symbolic,
      standardFill:
        nonSymbolic &&
        !!(flags & FontFlags.Nonsymbolic) &&
        encodingInfo?.dictionary &&
        encodingInfo.implicitBase &&
        encodingInfo.standardDifferences,
      usesNativeType1,
      usesNativeTrueType,
      inspectSimpleGlyphs:
        symbolic ||
        (type1 && (encodingInfo?.predefined || encodingInfo?.implicitBase)),
      trueType: undefined,
      nativeUnicode: undefined,
      simpleGlyph: undefined,
      program: null,
    };
  }

  async embedded(info, budget = this.streams) {
    if (info.program) {
      return info.program;
    }
    let status = "unknown";
    let glyphCount = null;
    let unembedded = false;
    let source = null;
    if (!(info.target instanceof Dict)) {
      return (info.program = { status, glyphCount });
    }
    const subtype = this.field(info.target, "Subtype");
    const descriptor = this.field(info.target, "FontDescriptor");
    if (absent(descriptor)) {
      status = "fail";
    } else if (descriptor instanceof Dict) {
      const sources = FONT_KEYS.filter(key => !absent(descriptor.getRaw(key)));
      if (!sources.length) {
        // Table 114 distinguishes a missing program from unreadable bytes.
        status = "fail";
        unembedded = true;
      } else if (sources.length === 1) {
        const key = sources[0];
        const stream = this.field(descriptor, key);
        if (stream instanceof BaseStream) {
          const external = this.field(stream.dict, "F");
          if (external !== UNKNOWN && !absent(external)) {
            status = "fail";
          } else {
            const bytes = await this.bytes(stream, budget);
            if (bytes && budget !== this.streams) {
              // Shared streams still cost work on every parse.
              if (bytes.length > budget.parseBytes) {
                return (info.program = { status, glyphCount });
              }
              budget.parseBytes -= bytes.length;
            }
            if (bytes && !bytes.length) {
              status = "fail";
            } else if (bytes) {
              const sfnt = sfntSignature(bytes);
              const openTypeCff =
                bytes.length >= 12 &&
                bytes[0] === 0x4f &&
                bytes[1] === 0x54 &&
                bytes[2] === 0x54 &&
                bytes[3] === 0x4f;
              const type1 =
                isName(subtype, "Type1") || isName(subtype, "MMType1");
              const trueType =
                isName(subtype, "TrueType") || isName(subtype, "CIDFontType2");
              const cidType0 = isName(subtype, "CIDFontType0");
              let programPresent = false;
              if (key === "FontFile" && type1) {
                programPresent =
                  bytes.length > 4 &&
                  ((bytes[0] === 0x25 && bytes[1] === 0x21) ||
                    (bytes[0] === 0x80 && bytes[1] === 0x01));
              } else if (key === "FontFile2" && trueType && sfnt) {
                glyphCount = trueTypeGlyphCount(bytes);
                programPresent = glyphCount !== null;
              } else if (key === "FontFile3") {
                const format = this.field(stream.dict, "Subtype");
                if (isName(format, "OpenType")) {
                  if (trueType && sfnt) {
                    glyphCount = trueTypeGlyphCount(bytes);
                    programPresent = glyphCount !== null;
                  } else if ((type1 || cidType0) && openTypeCff) {
                    programPresent = true;
                  }
                } else if (
                  (type1 && isName(format, "Type1C")) ||
                  (cidType0 && isName(format, "CIDFontType0C"))
                ) {
                  programPresent =
                    bytes.length >= 4 &&
                    bytes[0] === 1 &&
                    bytes[2] >= 4 &&
                    bytes[2] <= bytes.length;
                }
              }
              if (programPresent) {
                status = "pass";
                if (
                  (trueType ||
                    info.usesNativeType1 ||
                    info.nonSymbolic ||
                    info.inspectSimpleGlyphs ||
                    info.inspectRepertoire) &&
                  this.usesSupportedFilter(stream)
                ) {
                  const format =
                    key === "FontFile"
                      ? "Type1"
                      : this.field(stream.dict, "Subtype")?.name;
                  source = { bytes, format };
                  if (format === "Type1") {
                    source.length1 = this.field(stream.dict, "Length1");
                    source.length2 = this.field(stream.dict, "Length2");
                    source.length3 = this.field(stream.dict, "Length3");
                  }
                }
              }
            }
          }
        } else if (stream !== UNKNOWN) {
          status = "fail";
        }
      }
    }
    return (info.program = { status, glyphCount, source, unembedded });
  }

  type1Names(source) {
    if (source.names === undefined) {
      const { bytes, format, length1 } = source;
      source.names = readPdfAType1Encoding(bytes, format, length1);
    }
    return source.names;
  }

  // ISO 32000-1, 9.6.6 and 9.8.2. Read every named glyph in the original
  // program, independently of text use, /Encoding, /CharSet and ToUnicode.
  async repertoire(font, budget) {
    const subtype = this.field(font, "Subtype");
    if (isName(subtype, "Type3")) {
      const procs = this.field(font, "CharProcs");
      if (!(procs instanceof Dict) || procs.size > budget.glyphs) {
        return null;
      }
      budget.glyphs -= procs.size;
      for (const [, raw] of procs.getRawEntries()) {
        if (!(this.resolve(raw) instanceof BaseStream)) {
          return null;
        }
      }
      return [...procs.getKeys()];
    }
    if (!(subtype instanceof Name) || !SIMPLE_FONT_TYPES.has(subtype.name)) {
      // CID mappings select identifiers, not the standard Latin names.
      return null;
    }
    const { source } = await this.embedded(
      { target: font, inspectRepertoire: true },
      budget
    );
    if (!source) {
      return null;
    }
    const { bytes, format, length1, length2, length3 } = source;
    if (isName(subtype, "TrueType")) {
      return readTrueTypeRepertoire(bytes, {
        standardGlyphNames: MacStandardGlyphOrdering,
        glyphsUnicode: getGlyphsUnicode(),
      });
    }
    if (format === "Type1") {
      const names = readPdfAType1Glyphs(bytes, length1, length2, length3);
      return names && [...names];
    }
    return readPdfACffProgram(bytes, format)?.glyphs ?? null;
  }

  async cidRepertoire(font, descriptor, flags, budget) {
    const system = this.cidSystemInfo(font);
    const input = { flags, system };
    if (
      isName(this.field(font, "Subtype"), "CIDFontType2") &&
      supportsCidRepertoire(system)
    ) {
      const readMapping = async stream => {
        if (
          !(stream instanceof BaseStream) ||
          !this.usesSupportedFilter(stream)
        ) {
          return null;
        }
        const bytes = await this.bytes(stream, budget);
        if (!bytes || bytes.length > budget.parseBytes) {
          return null;
        }
        budget.parseBytes -= bytes.length;
        return bytes;
      };
      // ISO 32000-1, 9.7.4.2 requires an explicit mapping for embedded
      // Type 2 descendants. Read the descendant's ROS, even for Identity-H/V.
      const mapping = this.field(font, "CIDToGIDMap");
      input.cidToGid = isName(mapping, "Identity")
        ? "Identity"
        : await readMapping(mapping);
      const set = this.field(descriptor, "CIDSet");
      if (!absent(set)) {
        input.cidSet = await readMapping(set);
      }
      // An absent set is optional. A supplied but unreadable one cannot
      // establish membership, even if the mapping alone looks plausible.
      if (input.cidToGid && (absent(set) || input.cidSet)) {
        const { source } = await this.embedded(
          { target: font, inspectRepertoire: true },
          budget
        );
        input.bytes = source?.bytes;
      }
    }
    return checkCidTrueTypeRepertoire(input);
  }

  async checkRepertoires({ descriptors, incomplete }) {
    this.note(
      REPERTOIRE,
      "not-applicable",
      "",
      "No embedded font with a descriptor found."
    );
    if (incomplete) {
      this.note(REPERTOIRE, "unknown", incomplete.location, incomplete.detail);
    }
    // Reuse already decoded programs after the text inspection has finished.
    const budget = {
      decoded: new Map(),
      byRef: true,
      inputBytes: TOTAL_BYTES,
      remaining: this.streams.remaining,
      parseBytes: TOTAL_BYTES,
      glyphs: MAX_GLYPHS,
    };
    for (const [stream, value] of this.streams.decoded) {
      budget.decoded.set(stream.dict.objId || stream, value);
    }
    let remaining = MAX_VISITS;
    for (const [descriptor, { path, fonts }] of descriptors) {
      const location = path + "/Flags";
      const flags = this.field(descriptor, "Flags");
      const embedded = FONT_KEYS.some(key => !absent(descriptor.getRaw(key)));
      if (!fonts.length && embedded) {
        this.note(
          REPERTOIRE,
          "unknown",
          location,
          "The font owning the embedded program could not be established."
        );
      }
      for (const font of fonts) {
        if (--remaining < 0) {
          this.note(
            REPERTOIRE,
            "unknown",
            location,
            "The font inventory limit was reached."
          );
          return;
        }
        const subtype = this.field(font, "Subtype");
        const type3 = isName(subtype, "Type3");
        if (!embedded && !type3) {
          continue;
        }
        let result;
        if (
          isName(subtype, "CIDFontType0") ||
          isName(subtype, "CIDFontType2")
        ) {
          result = await this.cidRepertoire(font, descriptor, flags, budget);
        } else {
          const names =
            type3 && embedded ? null : await this.repertoire(font, budget);
          result = checkFontRepertoire(flags, names);
        }
        const { status, detail } = result;
        this.note(REPERTOIRE, status, location, detail);
        if (status === "fail") {
          return;
        }
      }
    }
  }

  async checkTrueType(info, path, visible) {
    if (info.symbolic) {
      if (info.trueType === undefined) {
        const { source, status } = await this.embedded(info);
        let cmap = null;
        if (source) {
          cmap = checkSymbolicTrueTypeCmap(source.bytes);
        } else if (status !== "fail") {
          cmap = {
            status: "unknown",
            detail: "The embedded symbolic TrueType program could not be read.",
          };
        }
        info.trueType = {
          encoding: checkSymbolicTrueTypeEncoding(info.encodingEvidence),
          cmap,
        };
      }
      const { encoding, cmap } = info.trueType;
      this.note(SYMBOLIC_ENCODING, encoding.status, path, encoding.detail);
      if (cmap) {
        this.note(SYMBOLIC_CMAP, cmap.status, path, cmap.detail);
      }
      return;
    }
    if (!info.nonSymbolic) {
      this.unknown(
        path,
        "The TrueType font flags could not be resolved unambiguously.",
        TTF_RULES
      );
      return;
    }
    if (info.trueType === undefined) {
      const { encodingInfo, encodingEvidence } = info;
      const { source, status } = await this.embedded(info);
      const reader =
        source && (info.usesNativeTrueType || encodingInfo?.predefined)
          ? readPdfATrueType(source.bytes, encodingInfo)
          : null;
      let hasWindowsUnicode = reader?.hasWindowsUnicode;
      if (!encodingInfo && encodingEvidence.hasDifferences && source) {
        hasWindowsUnicode = readTrueTypeMapping(
          source.bytes
        )?.hasWindowsUnicode;
      }
      const finding = checkTrueTypeEncoding({
        ...encodingEvidence,
        embedded: status === "unknown" ? undefined : status === "pass",
        hasWindowsUnicode,
      });
      info.trueType = { reader, finding };
    }
    if (visible && !info.trueType.checkedCmap) {
      info.trueType.checkedCmap = true;
      const { source, status } = info.program;
      if (source) {
        const cmap = checkNonSymbolicTrueTypeCmap(source.bytes);
        this.note(TTF_CMAP, cmap.status, path, cmap.detail);
      } else if (status !== "fail") {
        this.unknown(
          path,
          "The original TrueType program could not be inspected.",
          [TTF_CMAP]
        );
      }
    }
    const { status, detail } = info.trueType.finding;
    this.note(TTF_ENCODING, status, path, detail);
  }

  async readType1Unicode(info) {
    const { source } = await this.embedded(info);
    if (!source) {
      return null;
    }
    const names = this.type1Names(source);
    if (!names) {
      return null;
    }
    return code => {
      const name = names[code];
      if (name === undefined) {
        return "unknown";
      }
      return isAdobeGlyphName(name) ? "pass" : "fail";
    };
  }

  async readSimpleGlyphs(info) {
    const { source } = await this.embedded(info);
    if (!source) {
      return null;
    }
    const { bytes, format, length1, length2, length3 } = source;
    if (info.symbolic) {
      return readPdfANativeTrueType(bytes, { symbolic: true });
    }
    if (format !== "Type1") {
      return null;
    }
    const nativeNames = info.usesNativeType1 ? this.type1Names(source) : null;
    const { names } = info.encodingInfo;
    const program = readPdfAType1Program(bytes, length1, length2, length3);
    const decodedSubrs = new Map();
    const outlineByName = new Map();
    const components = new Map();
    const options = {
      otherSubrsCount: program?.otherSubrsCount,
      otherSubrsHintReplacement: program?.otherSubrsHintReplacement,
      otherSubrsFlex: program?.otherSubrsFlex,
      otherSubrsCounterControl: program?.otherSubrsCounterControl,
      otherSubrsIdentity: program?.otherSubrsIdentity,
      otherSubrsStackReturns: program?.otherSubrsStackReturns,
      blueShift: program?.blueShift,
      budget: this.type1Budget,
    };
    const getSubr = index => {
      const encrypted = program.subrs.get(index);
      if (!encrypted) {
        return undefined;
      }
      if (!decodedSubrs.has(index)) {
        decodedSubrs.set(
          index,
          decryptType1CharString(encrypted, program.lenIV)
        );
      }
      return decodedSubrs.get(index);
    };
    const inspectComponent = name => {
      if (!components.has(name)) {
        let outline;
        const status = inspectPdfAType1CharString(
          decryptType1CharString(program.glyphs.get(name), program.lenIV),
          getSubr,
          {
            ...options,
            // Both components must end with their own endchar commands.
            inspectSeac: () => ({ status: "fail" }),
            onOutline: componentOutline => {
              outline = componentOutline;
            },
          }
        );
        components.set(name, { status, ...outline });
      }
      return components.get(name);
    };
    return (code, inspectOutline) => {
      const name = names[code] || nativeNames?.[code];
      if (!name) {
        return null;
      }
      const notdef = name === ".notdef";
      const glyph = program?.glyphs.get(name);
      const present = program ? !notdef && glyph !== undefined : undefined;
      let evidence;
      if (present && inspectOutline) {
        if (!outlineByName.has(name)) {
          let boundsStatus = "pass";
          let width = null;
          const fontBBox =
            program.paintType === 0 && program.fontBBox?.some(value => value)
              ? program.fontBBox
              : null;
          const result = inspectPdfAType1CharString(
            decryptType1CharString(glyph, program.lenIV),
            getSubr,
            {
              ...options,
              inspectSeac: args =>
                inspectPdfAType1Seac(args, program, inspectComponent),
              onOutline: glyphOutline => {
                width = pdfAType1Width(program, glyphOutline);
                if (fontBBox) {
                  boundsStatus = checkType1OutlineBounds(
                    fontBBox,
                    glyphOutline
                  );
                }
              },
            }
          );
          outlineByName.set(name, {
            outline: result === "pass" ? boundsStatus : result,
            width: result === "pass" ? width : null,
          });
        }
        evidence = outlineByName.get(name);
      }
      return { present, notdef, ...evidence };
    };
  }

  showCid(code, info, program, path) {
    const { cidMap } = info;
    let gid = null;
    if (cidMap === null) {
      gid = code;
    } else if (cidMap !== UNKNOWN && code * 2 < cidMap.byteLength) {
      gid = cidMap.getUint16(code * 2);
    }
    if (gid === null) {
      this.unknown(
        path,
        "No usable original CID-to-glyph mapping was available.",
        [NOTDEF]
      );
    } else {
      this.note(
        NOTDEF,
        gid === 0 ? "fail" : "pass",
        path,
        gid === 0
          ? "The shown character maps to TrueType glyph zero (.notdef)."
          : "The original CID mapping avoids glyph zero."
      );
    }
    if (program?.status !== "pass") {
      return;
    }
    checkGlyphWidth(this, info, path, code, gid);
    if (gid === null || program.glyphCount === null) {
      this.unknown(
        path,
        "The original font program or CID-to-glyph mapping could not establish glyph presence.",
        [GLYPH]
      );
    } else {
      const present = gid < program.glyphCount;
      this.note(
        GLYPH,
        present ? "pass" : "fail",
        path,
        present
          ? "The original TrueType program defines the mapped glyph."
          : "The mapped glyph is absent in the original TrueType program."
      );
    }
  }

  showUnicode({ code, length, cid }, mapped, nativeStatus, info, path) {
    const {
      unicode,
      encodingInfo,
      type,
      nonSymbolic,
      symbolic,
      cidUnicode,
      cidUnicodeComplete,
    } = info;
    if (mapped !== undefined) {
      this.note(
        UNICODE,
        "pass",
        path,
        "The used source code has an explicit ToUnicode value."
      );
      const forbidden = FORBIDDEN_UNICODE_VALUES.find(value =>
        mapped.includes(value)
      );
      this.note(
        UNICODE_VALUE,
        forbidden === undefined ? "pass" : "fail",
        path,
        forbidden === undefined
          ? "The ToUnicode value of the used source code contains no forbidden code point."
          : `The ToUnicode value of the used source code contains U+${forbidden.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}.`
      );
      return;
    }
    if (
      !unicode ||
      (!symbolic && unicode.map && !unicode.map.contains(code, length))
    ) {
      this.unknown(
        path,
        "No complete Unicode mapping could be verified for this used source code.",
        UNICODE_RULES
      );
      return;
    }

    // PDF/A-3 permits the standard one-byte encodings and glyph-list
    // mappings for the supported simple font types. Do not infer semantics
    // from a substituted font or heuristic glyph-name conversion.
    const name = encodingInfo?.names[code];
    const declared =
      !symbolic &&
      (encodingInfo?.predefined || encodingInfo?.differencesByCode.has(code));
    const glyphListApplies =
      isName(type, "Type1") || isName(type, "MMType1") || isName(type, "Type3");
    const fallback =
      declared &&
      (encodingInfo.predefined || glyphListApplies || nonSymbolic) &&
      isAdobeGlyphName(name);
    // Table 114 and 9.6.6.4 fill unused slots in an Encoding dictionary.
    // An unreadable built-in encoding cannot prove a slot is undefined.
    // Once the name is known, 9.10.2 does not require a drawable glyph.
    const implicitName =
      info.standardFill &&
      !declared &&
      (info.program?.unembedded ||
        nativeStatus === "pass" ||
        nativeStatus === "fail") &&
      StandardEncoding[code];
    const implicitValue = implicitName
      ? getGlyphsUnicode()[implicitName]
      : undefined;
    const sourceCid = info.identity ? code : cid;
    const cidValue =
      sourceCid !== undefined ? cidUnicode?.(sourceCid) : undefined;
    // A native byte-to-GID lookup is independent of text extraction. A
    // named /StandardEncoding is not the implicit table used to complete
    // a TrueType Encoding dictionary. A usable Differences name still wins.
    let missingDetail;
    if (nonSymbolic && encodingInfo) {
      if (name === ".notdef") {
        missingDetail =
          "The selected .notdef name provides no Unicode mapping. It does not specify U+0000.";
      } else if (encodingInfo.nativeEncoding) {
        missingDetail =
          "No PDF Encoding or ToUnicode mapping was supplied. A native TrueType glyph index cannot establish Unicode.";
      } else if (!declared && encodingInfo.baseName === "StandardEncoding") {
        missingDetail =
          "An explicit StandardEncoding is not a supported Unicode mapping for this TrueType character.";
      } else if (
        !declared &&
        encodingInfo.implicitBase &&
        info.program?.status === "fail"
      ) {
        missingDetail =
          "The font has no embedded program, explicit base encoding or character name for this code.";
      }
    }
    const missing =
      missingDetail ||
      symbolic ||
      unicode.needsExplicitMap ||
      (cidUnicode && cidUnicodeComplete && cidValue === undefined) ||
      nativeStatus === "fail" ||
      (declared &&
        (glyphListApplies || (encodingInfo.predefined && !nonSymbolic)));
    if (
      fallback ||
      implicitValue !== undefined ||
      cidValue ||
      nativeStatus === "pass"
    ) {
      let detail =
        "The original embedded font program establishes the Unicode mapping.";
      if (fallback) {
        detail =
          "The original font encoding maps the used code through a known glyph name.";
      } else if (implicitValue !== undefined) {
        const hex = implicitValue.toString(16).padStart(4, "0").toUpperCase();
        detail = `The TrueType Encoding dictionary supplies /${implicitName} (U+${hex}) through implicit StandardEncoding.`;
      } else if (cidValue) {
        detail =
          "The original character code maps to Unicode through its Adobe CID collection.";
      }
      this.note(UNICODE, "pass", path, detail);
      this.note(
        UNICODE_VALUE,
        "pass",
        path,
        "The used code has no explicit ToUnicode value to check."
      );
    } else if (missing) {
      const detail = symbolic
        ? `Used symbolic TrueType code <${code.toString(16).padStart(2, "0")}> is missing its required ToUnicode mapping.`
        : `Used source code <${code.toString(16).padStart(length * 2, "0")}> has no usable Unicode mapping.`;
      this.note(UNICODE, "fail", path, missingDetail ?? detail);
      this.note(
        UNICODE_VALUE,
        "pass",
        path,
        "The forbidden Unicode value check has no destination for this source code."
      );
    } else if (cidUnicode || nativeStatus === "unknown") {
      this.unknown(
        path,
        cidUnicode
          ? "The available Adobe CID table could not establish a Unicode value for this used source code."
          : "The original font program could not establish a unique Unicode value for this used source code.",
        [UNICODE]
      );
      this.note(
        UNICODE_VALUE,
        "pass",
        path,
        "The used code has no explicit ToUnicode value to check."
      );
    } else {
      this.unknown(
        path,
        "No complete Unicode mapping could be verified for this used source code.",
        UNICODE_RULES
      );
    }
  }

  async showType3(name, font, state, path, depth, info, code) {
    const procedures = this.field(font, "CharProcs");
    if (!(procedures instanceof Dict)) {
      this.cidLimit.unknown(path, "The glyph programs could not be inspected.");
      this.note(
        EMBEDDED,
        procedures === UNKNOWN ? "unknown" : "fail",
        path,
        "The Type 3 font's glyph-procedure dictionary is missing or unreadable."
      );
      this.unknown(path, "No glyph procedure can be verified.", [
        GLYPH,
        GLYPH_WIDTH,
      ]);
      return;
    }
    this.note(
      EMBEDDED,
      "pass",
      path,
      "The Type 3 font uses PDF glyph procedures."
    );
    const procedure = name ? this.field(procedures, name) : UNKNOWN;
    if (procedure === UNKNOWN) {
      this.cidLimit.unknown(path, "The selected glyph program is unresolved.");
      this.unknown(path, "The Type 3 glyph could not be resolved.", [
        GLYPH,
        GLYPH_WIDTH,
      ]);
      return;
    }
    if (!(procedure instanceof BaseStream)) {
      this.note(
        GLYPH,
        "fail",
        path,
        "The shown Type 3 glyph is missing from /CharProcs."
      );
      return;
    }
    if (this.usedGlyphs) {
      const owner = font.objId || font;
      let glyphs = this.usedGlyphs.get(owner);
      if (!glyphs) {
        glyphs = new Set();
        this.usedGlyphs.set(owner, glyphs);
      }
      glyphs.add(procedure.dict?.objId || procedure);
    }
    const bytes = await this.bytes(procedure);
    checkGlyphWidth(this, info, path, code, null, type3Width(bytes));
    if (!bytes?.length) {
      this.cidLimit.unknown(
        path,
        "The selected glyph program could not be read."
      );
      this.unknown(path, "The Type 3 glyph procedure could not be read.", [
        GLYPH,
      ]);
      return;
    }
    this.note(
      GLYPH,
      "pass",
      path,
      "The Type 3 font defines the named glyph in /CharProcs."
    );
    const entry = font.getRaw("Resources");
    const glyphResources = absent(entry)
      ? state.pageResources
      : this.resolve(entry);
    await this.nestedContent(
      procedure,
      glyphResources,
      state,
      path + "/CharProcs",
      depth + 1
    );
  }

  async show(strings, state, path, depth) {
    const { font, mode } = state;
    const relevant = mode === 3 ? TEXT_RULES : RULES;
    if (!(font instanceof Dict)) {
      this.unknown(
        path,
        "The font selected for shown text could not be resolved.",
        relevant
      );
      return;
    }
    if (!this.fonts.has(font)) {
      this.fonts.set(font, await this.fontInfo(font, path));
      this.counts.fonts++;
    }
    const info = this.fonts.get(font);
    const type3 = isName(info.type, "Type3");
    const composite = isName(info.type, "Type0");
    const visible = mode !== 3 && mode !== UNKNOWN;
    if (type3 && !visible) {
      // Tr 3 is not evidence that a Type 3 procedure contains no text.
      this.cidLimit.unknown(path, "Nested Type 3 text was not inspected.");
    }
    // Rendering mode 3 exempts embedding and glyph presence, not Encoding.
    if (isName(info.type, "TrueType")) {
      await this.checkTrueType(info, path, visible);
    } else if (!(info.type instanceof Name)) {
      this.unknown(
        path,
        "The font subtype could not be resolved.",
        ENCODING_RULES
      );
    }
    let program = null;
    if (mode === UNKNOWN) {
      this.unknown(path, "The text rendering mode could not be established.", [
        EMBEDDED,
        GLYPH,
        GLYPH_WIDTH,
        ...(info.nonSymbolic ? [TTF_CMAP] : []),
      ]);
    } else if (visible && !type3) {
      program = await this.embedded(info);
      this.note(
        EMBEDDED,
        program.status,
        path,
        {
          pass: "An original font program stream is embedded.",
          fail: "A font used for rendering has no original embedded font program.",
          unknown: "The original font program could not be verified.",
        }[program.status]
      );
      if (program.status === "unknown") {
        this.unknown(
          path,
          "The original program could not be checked for used glyphs.",
          [GLYPH, GLYPH_WIDTH]
        );
      }
    }
    if (
      !(info.type instanceof Name) ||
      (composite && !info.identity && !info.encodingMap)
    ) {
      this.unknown(
        path,
        "This font's original character mapping is not supported.",
        visible
          ? [GLYPH, GLYPH_WIDTH, NOTDEF, ...UNICODE_RULES]
          : [NOTDEF, ...UNICODE_RULES]
      );
      return;
    }
    const width = info.identity ? 2 : 1;
    for (const text of strings) {
      if (info.identity && text.length % 2 !== 0) {
        this.unknown(
          path,
          "The shown text ends inside a character code.",
          relevant
        );
        continue;
      }
      for (let i = 0; i < text.length;) {
        if (this.counts.glyphs >= MAX_GLYPHS) {
          if (type3) {
            this.cidLimit.unknown(
              path,
              "The glyph traversal limit was reached."
            );
          }
          this.unknown(
            path,
            "The number of inspected character codes was limited.",
            relevant
          );
          return;
        }
        this.counts.glyphs++;
        const first = text.charCodeAt(i);
        const second = info.identity ? text.charCodeAt(i + 1) : 0;
        if (first > 255 || second > 255) {
          this.unknown(
            path,
            "The original text does not resolve to byte-valued character codes.",
            relevant
          );
          break;
        }
        const encoded = info.encodingMap
          ? info.encodingMap.readCode(text, i)
          : {
              code: info.identity ? 256 * first + second : first,
              length: width,
            };
        if (!encoded) {
          this.unknown(
            path,
            "The original encoding cannot segment the remaining shown text.",
            relevant
          );
          break;
        }
        const { code, length, cid } = encoded;
        i += length;
        const mapped = info.unicode?.map?.lookup(code, length);
        const trueTypeGlyph = info.trueType?.reader?.lookup(code);
        let nativeStatus;
        if (mapped === undefined && info.unicode) {
          if (info.usesNativeTrueType) {
            nativeStatus = trueTypeGlyph?.unicodeStatus;
          } else if (
            info.usesNativeType1 &&
            !info.encodingInfo.differencesByCode.has(code)
          ) {
            if (info.nativeUnicode === undefined) {
              info.nativeUnicode = await this.readType1Unicode(info);
            }
            nativeStatus = info.nativeUnicode?.(code);
          }
        }
        this.showUnicode(encoded, mapped, nativeStatus, info, path);
        if (composite) {
          if (!info.cidSystemConflict && (info.identity || cid !== undefined)) {
            this.showCid(info.identity ? code : cid, info, program, path);
          } else {
            this.unknown(
              path,
              "The original encoding could not establish the glyph index.",
              visible ? [GLYPH, GLYPH_WIDTH, NOTDEF] : [NOTDEF]
            );
          }
          continue;
        }
        if (info.inspectSimpleGlyphs && info.simpleGlyph === undefined) {
          info.simpleGlyph = await this.readSimpleGlyphs(info);
        }
        const glyph = trueTypeGlyph ?? info.simpleGlyph?.(code, visible);
        if (program?.status === "pass") {
          checkGlyphWidth(this, info, path, code, glyph?.gid, glyph?.width);
        }
        const name = info.symbolic ? null : info.encodingInfo?.names[code];
        if (name === ".notdef" || glyph?.notdef) {
          this.note(
            NOTDEF,
            "fail",
            path,
            "The original font encoding selects .notdef for the shown character."
          );
        } else if (type3 && name) {
          this.note(
            NOTDEF,
            "pass",
            path,
            "The Type 3 encoding selects a named glyph."
          );
        } else if (glyph?.present) {
          this.note(
            NOTDEF,
            "pass",
            path,
            "The original font encoding selects a defined glyph other than .notdef."
          );
        } else {
          this.unknown(
            path,
            "The original simple font mapping was not fully verified.",
            [NOTDEF]
          );
        }
        if (visible && type3) {
          await this.showType3(name, font, state, path, depth, info, code);
        } else if (glyph?.outline) {
          this.note(
            GLYPH,
            glyph.outline,
            path,
            {
              pass: "The original Type 1 outline and its called subroutines have a verified execution path.",
              fail: "The original Type 1 outline or a called subroutine is invalid.",
              unknown:
                "The original Type 1 outline and its called subroutines could not be verified.",
            }[glyph.outline]
          );
        } else if (visible && glyph?.present !== undefined) {
          const missing = glyph.missingMapping
            ? "The original TrueType font has neither a Microsoft Symbol (3, 0) nor a Macintosh Roman (1, 0) cmap for the shown character."
            : "The original embedded font program does not define a usable glyph for the shown character.";
          this.note(
            GLYPH,
            glyph.present ? "pass" : "fail",
            path,
            glyph.present
              ? "The original embedded font program defines the selected glyph."
              : missing
          );
        } else if (program?.status === "pass") {
          this.unknown(
            path,
            "Original glyph validation for this simple font format or encoding is outside this inspection.",
            [GLYPH]
          );
        }
      }
    }
  }

  finish() {
    const [scope] = this.cidLimit.checks();
    const finding = this.checks.get(CID_LIMIT);
    if (this.cidLimit.occurrence && finding) {
      // One overrun suffices. A pass requires all uses and bases to be known.
      if (this.cidLimit.incomplete && finding.status === "pass") {
        Object.assign(scope, this.cidLimit.incomplete);
      } else {
        Object.assign(scope, finding);
      }
    }
    return {
      checks: [
        ...[...ALL_RULES, REPERTOIRE].map(
          id =>
            this.checks.get(id) || {
              id,
              status: "not-applicable",
              location: "",
              detail: "No applicable shown text in the inspected content.",
            }
        ),
        scope,
      ],
      counts: this.counts,
    };
  }
}

async function inspectPdfAFonts(
  xref,
  trusted,
  usedGlyphs,
  fetchBuiltInCMap,
  fontInventory
) {
  const inspection = new PdfAFontInspection(xref, usedGlyphs, fetchBuiltInCMap);
  if (!trusted || xref.encrypt) {
    inspection.unknown(
      "/Root",
      "The effective font-use graph could not be verified."
    );
    inspection.unknown("/Root", "The font inventory could not be verified.", [
      REPERTOIRE,
    ]);
    return inspection.finish();
  }
  const root = inspection.field(xref.trailer, "Root");
  if (root instanceof Dict) {
    await inspection.page(root.getRaw("Pages"), null, "/Root/Pages", 0);
  } else {
    inspection.unknown("/Root", "The document catalog could not be resolved.");
  }
  await inspection.checkRepertoires(fontInventory);
  return inspection.finish();
}

export { inspectPdfAFonts };
