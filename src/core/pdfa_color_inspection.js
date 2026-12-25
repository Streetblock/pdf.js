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
  CIRCULAR_REF,
  Cmd,
  Dict,
  EOF,
  isName,
  Name,
  Ref,
} from "./primitives.js";
import { escapePDFName, MissingDataException } from "./core_utils.js";
import { Lexer, Parser } from "./parser.js";
import {
  resolvePdfAObject,
  UNREADABLE_PDF_A_OBJECT,
} from "./pdfa_object_inspection.js";
import { BaseStream } from "./base_stream.js";
import { EvaluatorPreprocessor } from "./evaluator.js";
import { EXPLICIT_RESOURCES } from "./pdfa_resource_inspection.js";
import { FlateStream } from "./flate_stream.js";
import { PdfARuleApplicability } from "./pdfa_rule_applicability.js";
import { PdfASpotInspection } from "./pdfa_spot_inspection.js";
import { readFlate } from "./pdfa_xref_inspection.js";
import { Stream } from "./stream.js";
import { TransparencyInspection } from "./pdfa_transparency_inspection.js";

const INTENT = "PDF-OUTPUT-INTENT",
  ICC = "PDF-ICC-STRUCTURE";
const OUTPUT = "6.2.3-1",
  SHARED = "6.2.3-2",
  EXTERNAL = "6.2.3-3";
const INPUT = "6.2.4.2-1";
const OVERPRINT = "6.2.4.2-2";
const DEVICES = new Map([
  [
    "DeviceRGB",
    {
      id: "6.2.4.3-2",
      signature: "RGB ",
      components: 3,
      substitute: "DefaultRGB",
    },
  ],
  [
    "DeviceCMYK",
    {
      id: "6.2.4.3-3",
      signature: "CMYK",
      components: 4,
      substitute: "DefaultCMYK",
    },
  ],
  [
    "DeviceGray",
    {
      id: "6.2.4.3-4",
      signature: "GRAY",
      components: 1,
      substitute: "DefaultGray",
    },
  ],
]);
const PAINT = [
  ICC,
  INPUT,
  ...Array.from(DEVICES.values(), device => device.id),
];
const RULES = [INTENT, OUTPUT, SHARED, EXTERNAL, ...PAINT];
const UNKNOWN = Symbol("unknown");
const OPAQUE = { blend: false, fillAlpha: 1, strokeAlpha: 1, mask: false };
const RANK = { "not-applicable": 0, pass: 1, unknown: 2, fail: 3 };
const MAX_DEPTH = 32,
  MAX_ITEMS = 8192,
  MAX_OPS = 200000;
const MAX_BYTES = 4 * 1024 * 1024,
  TOTAL_BYTES = 16 * 1024 * 1024;
const CHANNELS = new Map([
  ["GRAY", 1],
  ["RGB ", 3],
  ["CMYK", 4],
  ["Lab ", 3],
]);
const INPUT_CLASSES = new Set(["prtr", "mntr", "scnr", "spac"]);
const SHORTCUTS = {
  g: "DeviceGray",
  G: "DeviceGray",
  rg: "DeviceRGB",
  RG: "DeviceRGB",
  k: "DeviceCMYK",
  K: "DeviceCMYK",
};
const FILL = new Set(["f", "F", "f*", "B", "B*", "b", "b*"]);
const STROKE = new Set(["S", "s", "B", "B*", "b", "b*"]);
const TEXT = new Set(["Tj", "TJ", "'", '"']);

const absent = value => value === null || value === undefined;
const at = (path, key) => path + "/" + key;

function profileHeader(bytes) {
  if (!bytes) {
    return { status: "unknown" };
  }
  if (bytes.length < 132) {
    return { status: "fail" };
  }
  const word = offset =>
    String.fromCharCode(...bytes.subarray(offset, offset + 4));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = view.getUint32(0),
    count = view.getUint32(128);
  const dataStart = 132 + 12 * count;
  if (
    word(36) !== "acsp" ||
    !count ||
    size < dataStart ||
    size > bytes.length
  ) {
    return { status: "fail" };
  }
  if (count > 4096 || size < bytes.length) {
    return { status: "unknown" };
  }
  for (let i = 0; i < count; i++) {
    const offset = view.getUint32(136 + 12 * i),
      length = view.getUint32(140 + 12 * i);
    if (
      offset < dataStart ||
      offset % 4 ||
      length < 8 ||
      offset + length > size
    ) {
      return { status: "fail" };
    }
  }
  return {
    status: "pass",
    deviceClass: word(12),
    space: word(16),
    major: bytes[8],
  };
}

// Look at selected colour spaces, independently of the preflight of all
// declared ICC profiles. An unused resource does not select a colour space.
// Conversely, cs/CS alone is enough, even before a painting operator.
class ColorRules {
  constructor(host) {
    this.host = host;
    this.remaining = MAX_OPS;
    this.spots = new PdfASpotInspection(host, UNKNOWN);
    this.overprint = null;
    this.deviceN = new PdfARuleApplicability(
      ["6.1.13-9", "6.2.4.4-1"],
      "No DeviceN colour space was encountered."
    );
    this.separation = new PdfARuleApplicability(
      ["6.2.4.4-2"],
      "No Separation colour space was encountered."
    );
    this.cmyk = new PdfARuleApplicability(
      [OVERPRINT],
      "No ICCBased CMYK colour space was encountered."
    );
  }

  checks() {
    const results = new Map(this.spots.checks().map(item => [item.id, item]));
    if (this.overprint) {
      results.set(OVERPRINT, this.overprint);
    }
    // An incomplete search can still prove a violation. It cannot prove
    // agreement across the document, or that no forbidden paint occurred.
    return [this.deviceN, this.separation, this.cmyk].flatMap(scope =>
      scope.checks().map(item => {
        const finding = results.get(item.id);
        if (!scope.occurrence || !finding) {
          return item;
        }
        if (scope.incomplete && finding.status === "pass") {
          return { ...item, ...scope.incomplete };
        }
        return { ...finding, applicability: "applicable" };
      })
    );
  }

  // ISO 32000-1, Table 58. A supplied OP also sets the nonstroking
  // flag unless the same dictionary contains an explicit op.
  graphicsState(gs, state) {
    const stroke = this.host.get(gs, "OP");
    const fill = this.host.get(gs, "op") ?? stroke;
    const mode = this.host.get(gs, "OPM");
    if (!absent(stroke)) {
      state.strokeOverprint = typeof stroke === "boolean" ? stroke : UNKNOWN;
    }
    if (!absent(fill)) {
      state.fillOverprint = typeof fill === "boolean" ? fill : UNKNOWN;
    }
    if (!absent(mode)) {
      state.overprintMode = mode === 0 || mode === 1 ? mode : UNKNOWN;
    }
  }

  // Test at the point of use. A gs or Q between cs/CS and painting
  // can change either flag or the mode independently of the colour.
  paint(state, kind, path) {
    if (!state[kind + "CMYK"] || state.ignoreColors) {
      return;
    }
    const flag = state[kind + "Overprint"];
    const mode = state.overprintMode;
    if (flag === false || mode === 0) {
      return;
    }
    if (flag === true && mode === 1) {
      if (this.overprint?.status !== "fail") {
        this.overprint = {
          id: OVERPRINT,
          status: "fail",
          location: path,
          detail: `ICCBased CMYK ${kind} uses overprinting with OPM 1.`,
        };
      }
    } else {
      this.cmyk.unknown(
        path,
        `The ${kind} overprint flag or mode is unresolved.`
      );
    }
  }

  unknown(
    path,
    detail = "A used colour space could not be resolved.",
    state = null
  ) {
    this.deviceN.unknown(path, detail);
    this.separation.unknown(path, detail);
    this.cmyk.unknown(path, detail);
    if (state && !state.ignoreColors) {
      this.host.unknown(path, detail);
      this.host.unknownInheritedDefaults(state.inheritedResources, path);
    }
  }

  async group(owner, resources, path) {
    const group = this.host.get(owner, "Group");
    if (absent(group)) {
      return;
    }
    if (!(group instanceof Dict)) {
      this.unknown(at(path, "Group"));
      return;
    }
    const cs = this.host.get(group, "CS");
    if (!absent(cs)) {
      await this.use(cs, resources, at(path, "Group/CS"));
    }
  }

  async device(device, resources, path, state = null, depth = 0) {
    const name = device.substitute;
    // TechNote 0010 A011/A015: an explicit selection already needs
    // calibration. Keep the paint-dependent overprint check separate.
    const value =
      state && !state.ignoreColors
        ? await this.host.checkDevice(
            device,
            resources,
            state.inheritedResources,
            path
          )
        : this.host.resource(resources, "ColorSpace", name);
    if (!absent(value)) {
      // This is a substitution, not a new selection. Keep the same depth
      // budget even for a malformed default referring to itself.
      const cmyk = await this.use(
        value,
        resources,
        at(path, name),
        null,
        depth + 1
      );
      if (cmyk && device.signature !== "CMYK") {
        this.cmyk.unknown(
          path,
          "The default colour space has the wrong number of components."
        );
        return false;
      }
      return cmyk;
    }
    return false;
  }

  // Return true for a CMYK paint source. A CMYK profile nested in
  // an alternate or a blending space alone is not a CMYK paint.
  async use(raw, resources, path, state = null, depth = 0) {
    const host = this.host;
    if (--this.remaining < 0 || depth > MAX_DEPTH) {
      this.unknown(
        path,
        "The colour space traversal limit was reached.",
        state
      );
      return false;
    }
    const space = host.resolve(raw);
    if (space instanceof Name) {
      if (space.name === "Pattern") {
        return false;
      }
      const device = DEVICES.get(space.name);
      if (device) {
        return this.device(device, resources, path, state, depth);
      }
      const target = host.resource(resources, "ColorSpace", space.name);
      return this.use(
        target,
        resources,
        at(path, escapePDFName(space.name.slice(0, 127))),
        state,
        depth + 1
      );
    }
    if (!Array.isArray(space)) {
      this.unknown(path, undefined, state);
      return false;
    }
    const type = host.resolve(space[0]);
    // ISO 19005-3, 6.2.4.4 and 6.2.4.5 also cover alternate spaces,
    // colourants and the bases of Indexed and Pattern spaces.
    const nested = (value, key) =>
      this.use(value, resources, at(path, key), state, depth + 1);
    switch (type?.name) {
      case "CalRGB":
      case "CalGray":
      case "Lab":
        break;
      case "Indexed":
        await nested(space[1], "Base");
        break;
      case "Pattern":
        if (space.length > 1) {
          await nested(space[1], "Base");
        }
        break;
      case "ICCBased": {
        const stream = host.resolve(space[1]);
        const header =
          stream instanceof BaseStream ? await host.readProfile(stream) : null;
        const n =
          stream instanceof BaseStream ? host.get(stream.dict, "N") : null;
        if (!CHANNELS.has(header?.space) || n !== CHANNELS.get(header.space)) {
          this.cmyk.unknown(
            path,
            "The ICC data colour space and component count could not be confirmed."
          );
        } else if (header.space === "CMYK") {
          this.cmyk.present(path, "ICCBased CMYK is used.");
          this.overprint ??= {
            id: OVERPRINT,
            status: "pass",
            location: path,
            detail:
              "No ICCBased CMYK paint with enabled overprinting and OPM 1 was found.",
          };
          return true;
        }
        break;
      }
      case "Separation":
        this.separation.present(path, "A Separation colour space is used.");
        await this.spots.separation(space, path);
        await nested(space[2], "Alternate");
        break;
      case "DeviceN": {
        this.deviceN.present(path, "A DeviceN colour space is used.");
        await this.spots.deviceN(space, path);
        await nested(space[2], "Alternate");
        const attributes = host.resolve(space[4]);
        if (absent(attributes)) {
          break;
        }
        if (!(attributes instanceof Dict)) {
          this.unknown(at(path, "Attributes"), undefined, state);
          break;
        }
        const process = host.get(attributes, "Process");
        if (!absent(process)) {
          await nested(
            process instanceof Dict ? host.get(process, "ColorSpace") : UNKNOWN,
            "Process/ColorSpace"
          );
        }
        const colorants = host.get(attributes, "Colorants");
        if (colorants instanceof Dict) {
          let index = 0;
          for (const value of colorants.getRawValues()) {
            await nested(value, "Colorants[" + index++ + "]");
            if (this.remaining < 0) {
              break;
            }
          }
        } else if (!absent(colorants)) {
          this.unknown(at(path, "Colorants"), undefined, state);
        }
        break;
      }
      default:
        this.unknown(path, undefined, state);
    }
    return false;
  }
}

class ColorInspection {
  constructor(xref) {
    this.xref = xref;
    this.results = new Map();
    this.counts = {
      pages: 0,
      streams: 0,
      outputIntents: 0,
      iccProfiles: 0,
      deviceUses: 0,
    };
    this.byteBudget = TOTAL_BYTES;
    this.items = MAX_ITEMS;
    this.ops = MAX_OPS;
    this.bytesCache = new Map();
    this.profiles = new Map();
    this.pageNodes = new Set();
    this.resourceNodes = new Set();
    this.forms = new Set();
    this.usedForms = new Set();
    this.colorRules = new ColorRules(this);
    this.output = null;
    this.pageUse = null;
    this.transparency = new TransparencyInspection(this, UNKNOWN);
  }

  note(id, status, location, detail) {
    if (RANK[status] > (RANK[this.results.get(id)?.status] ?? -1)) {
      this.results.set(id, { id, status, location, detail });
    }
  }

  check(id, condition, path, failure) {
    this.note(
      id,
      condition ? "pass" : "fail",
      path,
      condition ? "Checked the supported condition." : failure
    );
  }

  unknown(path, detail, ids = PAINT) {
    for (const id of ids) {
      this.note(id, "unknown", path, detail);
    }
  }

  useTransparency(evidence, path) {
    if (
      this.pageUse &&
      this.pageUse.transparent !== true &&
      evidence !== false
    ) {
      this.pageUse.transparent = evidence;
      this.pageUse.location = path;
    }
  }

  unavailable(path, detail) {
    this.colorRules.unknown(path, detail);
    this.unknown(path, detail);
    this.transparency.unknown(path, detail, !this.pageUse);
    this.useTransparency(UNKNOWN, path);
  }

  take(path, depth) {
    if (depth <= MAX_DEPTH && this.items-- > 0) {
      return true;
    }
    this.colorRules.unknown(
      path,
      "The color inspection reached its traversal limit."
    );
    this.unknown(path, "The color inspection reached its traversal limit.");
    return false;
  }

  resolve(value) {
    if (!(value instanceof Ref)) {
      return value === CIRCULAR_REF ? UNKNOWN : value;
    }
    try {
      const entry = this.xref.getEntry(value.num);
      if (!entry || (entry.uncompressed ? entry.gen : 0) !== value.gen) {
        return UNKNOWN;
      }
      const resolved = this.xref.fetch(value);
      return absent(resolved) || resolved === CIRCULAR_REF ? UNKNOWN : resolved;
    } catch (error) {
      if (error instanceof MissingDataException) {
        throw error;
      }
      return UNKNOWN;
    }
  }

  get(dict, key) {
    return this.resolve(dict?.getRaw(key));
  }

  async bytes(stream) {
    if (
      !(stream instanceof BaseStream) ||
      !absent(this.get(stream.dict, "F"))
    ) {
      return null;
    }
    if (this.bytesCache.has(stream)) {
      return this.bytesCache.get(stream);
    }
    let bytes = null;
    const source = stream instanceof FlateStream ? stream.stream : stream;
    const limit = Math.min(MAX_BYTES, this.byteBudget);
    if (limit > 0 && source instanceof Stream && source.length <= MAX_BYTES) {
      try {
        if (stream instanceof FlateStream) {
          if (typeof DecompressionStream === "function") {
            bytes = await readFlate(
              source.getByteRange(source.start, source.end),
              limit
            );
          }
        } else if (source.length <= limit) {
          bytes = source.getByteRange(source.start, source.end);
        }
      } catch (error) {
        if (error instanceof MissingDataException) {
          throw error;
        }
      }
    }
    this.bytesCache.set(stream, bytes);
    if (bytes) {
      this.byteBudget -= bytes.length;
      this.counts.streams++;
    }
    return bytes;
  }

  async readProfile(stream) {
    if (!this.profiles.has(stream)) {
      this.counts.iccProfiles++;
      const external = this.get(stream.dict, "F");
      this.profiles.set(
        stream,
        external !== UNKNOWN && !absent(external)
          ? { status: "fail" }
          : profileHeader(await this.bytes(stream))
      );
    }
    return this.profiles.get(stream);
  }

  async profile(stream, path, use) {
    const id = use === "output" ? OUTPUT : INPUT;
    if (!(stream instanceof BaseStream)) {
      const status = stream === UNKNOWN ? "unknown" : "fail";
      this.note(
        ICC,
        status,
        path,
        "The ICC profile is not a readable embedded stream."
      );
      this.note(
        id,
        status,
        path,
        "No embedded ICC profile stream could be verified."
      );
      return null;
    }
    const profile = await this.readProfile(stream);
    this.note(
      ICC,
      profile.status,
      path,
      {
        pass: "ICC signature, profile size and tag extents were checked.",
        fail: "The ICC stream is external or its signature, size or tag extents are invalid.",
        unknown: "ICC profile bytes could not be fully inspected.",
      }[profile.status]
    );
    if (profile.status !== "pass") {
      this.note(
        id,
        profile.status,
        path,
        "The original ICC profile header could not be verified."
      );
      return null;
    }
    const output = use === "output";
    const allowedClass = output
      ? ["prtr", "mntr"].includes(profile.deviceClass)
      : INPUT_CLASSES.has(profile.deviceClass);
    const allowedSpace =
      CHANNELS.has(profile.space) && (!output || profile.space !== "Lab ");
    const allowed =
      allowedClass && allowedSpace && profile.major >= 2 && profile.major < 5;
    this.check(
      id,
      allowed,
      path,
      "ICC profile class, data color space or version is outside the supported PDF/A-3 range."
    );
    return allowed ? profile : null;
  }

  async intents(catalog) {
    const path = "/Root/OutputIntents";
    const intents = this.get(catalog, "OutputIntents");
    if (absent(intents)) {
      return;
    }
    if (!Array.isArray(intents) || intents.length > 128) {
      this.note(
        INTENT,
        intents === UNKNOWN || Array.isArray(intents) ? "unknown" : "fail",
        path,
        "The output intents entry is not a readable array of supported size."
      );
      this.output = UNKNOWN;
      return;
    }
    let common,
      unresolved = false;
    for (let i = 0; i < intents.length; i++) {
      const location = path + "[" + i + "]";
      const intent = this.resolve(intents[i]);
      if (!(intent instanceof Dict)) {
        this.note(
          INTENT,
          intent === UNKNOWN ? "unknown" : "fail",
          location,
          "Output intent is not a readable dictionary."
        );
        unresolved = true;
        continue;
      }
      this.counts.outputIntents++;
      const type = this.get(intent, "Type"),
        sub = this.get(intent, "S");
      const condition = this.get(intent, "OutputConditionIdentifier");
      const fieldsValid =
        (absent(type) || isName(type, "OutputIntent")) &&
        sub instanceof Name &&
        typeof condition === "string";
      if ([type, sub, condition].includes(UNKNOWN)) {
        this.note(
          INTENT,
          "unknown",
          location,
          "Output intent fields could not be resolved."
        );
      } else {
        this.check(
          INTENT,
          fieldsValid,
          location,
          "The output intent has an invalid type, subtype or output condition identifier."
        );
      }
      if (sub === UNKNOWN) {
        unresolved = true;
        this.note(
          EXTERNAL,
          "unknown",
          location,
          "The output intent subtype is unreadable."
        );
      } else if (isName(sub, "GTS_PDFX")) {
        this.check(
          EXTERNAL,
          absent(intent.getRaw("DestOutputProfileRef")),
          location,
          "PDF/X output intent contains an external destination profile reference."
        );
      }
      const raw = intent.getRaw("DestOutputProfile");
      if (!absent(raw) && intents.length > 1) {
        const stream = this.resolve(raw);
        const same =
          raw instanceof Ref &&
          (!common || (raw.num === common.num && raw.gen === common.gen));
        if (same && stream instanceof BaseStream) {
          const profile = await this.readProfile(stream);
          this.note(
            SHARED,
            profile.status,
            location,
            profile.status === "pass"
              ? "The shared ICC stream identity, header and tag extents were checked."
              : "The shared destination profile must be an embedded ICC stream with a readable header and tag table."
          );
        } else if (same && stream === UNKNOWN) {
          this.note(
            SHARED,
            "unknown",
            location,
            "The shared destination profile could not be resolved."
          );
        } else {
          this.note(
            SHARED,
            "fail",
            location,
            "Destination profiles must be the same indirect stream object."
          );
        }
        common ||= raw;
      }
      if (!isName(sub, "GTS_PDFA1")) {
        continue;
      }
      const stream = this.resolve(raw);
      const profilePath = at(location, "DestOutputProfile");
      const external =
        stream instanceof BaseStream ? this.get(stream.dict, "F") : null;
      if (stream === UNKNOWN || external === UNKNOWN) {
        this.note(
          INTENT,
          "unknown",
          profilePath,
          "The destination ICC stream could not be resolved."
        );
      } else {
        this.check(
          INTENT,
          stream instanceof BaseStream && absent(external),
          profilePath,
          "PDF/A output intent lacks an embedded destination ICC stream."
        );
      }
      const info = await this.profile(stream, profilePath, "output");
      if (
        !fieldsValid ||
        !info ||
        (this.output && this.output !== info.space)
      ) {
        unresolved = true;
      } else {
        this.output = info.space;
      }
    }
    if (unresolved) {
      this.output = UNKNOWN;
      if (intents.length > 1) {
        this.note(
          SHARED,
          "unknown",
          path,
          "A complete shared-profile comparison could not be made."
        );
      }
    }
  }

  resource(resources, group, name) {
    const dict =
      resources instanceof Dict ? this.get(resources, group) : resources;
    if (dict instanceof Dict) {
      return this.get(dict, name);
    }
    return absent(dict) ? undefined : UNKNOWN;
  }

  async color(raw, resources, path, depth = 0) {
    if (depth > MAX_DEPTH) {
      return UNKNOWN;
    }
    const space = this.resolve(raw);
    if (space instanceof Name) {
      if (DEVICES.has(space.name)) {
        return { device: DEVICES.get(space.name), resources };
      }
      if (space.name === "Pattern") {
        return { pattern: true };
      }
      const next = this.resource(resources, "ColorSpace", space.name);
      return absent(next)
        ? UNKNOWN
        : this.color(next, resources, path, depth + 1);
    }
    if (!Array.isArray(space) || !(space[0] instanceof Name)) {
      return UNKNOWN;
    }
    const type = space[0].name;
    if (type === "Pattern") {
      return { pattern: true };
    }
    if (type === "ICCBased") {
      const stream = this.resolve(space[1]);
      const info = await this.profile(stream, path, "input");
      if (!info) {
        return UNKNOWN;
      }
      const n = this.get(stream.dict, "N");
      if (n === UNKNOWN) {
        this.note(
          ICC,
          "unknown",
          at(path, "N"),
          "The ICCBased component count is unreadable."
        );
        return UNKNOWN;
      }
      this.check(
        ICC,
        n === CHANNELS.get(info.space),
        at(path, "N"),
        "ICCBased /N does not match the profile's data color space."
      );
      return n === CHANNELS.get(info.space) ? { components: n } : UNKNOWN;
    }
    if (type === "Indexed") {
      const base = await this.color(
        space[1],
        resources,
        at(path, "Base"),
        depth + 1
      );
      return base === UNKNOWN ? UNKNOWN : { ...base, forbiddenDefault: true };
    }
    if (["CalGray", "CalRGB", "Lab"].includes(type)) {
      const params = this.resolve(space[1]);
      const white =
        params instanceof Dict ? this.get(params, "WhitePoint") : null;
      if (
        Array.isArray(white) &&
        white.length === 3 &&
        white.every(Number.isFinite) &&
        white[0] > 0 &&
        white[1] === 1 &&
        white[2] > 0
      ) {
        return {
          components: type === "CalGray" ? 1 : 3,
          forbiddenDefault: type === "Lab",
        };
      }
    }
    return UNKNOWN;
  }

  async resources(resources, path) {
    if (!(resources instanceof Dict) || this.resourceNodes.has(resources)) {
      return;
    }
    this.resourceNodes.add(resources);
    const spaces = this.get(resources, "ColorSpace");
    if (spaces === UNKNOWN) {
      this.unknown(
        path,
        "The color space resource dictionary could not be resolved."
      );
    } else if (spaces instanceof Dict) {
      let index = 0;
      for (const value of spaces.getRawValues()) {
        if (!this.take(path, 0)) {
          break;
        }
        await this.color(value, resources, path + "[" + index++ + "]");
      }
    }
  }

  inheritedResources(owner, fallback) {
    const local = resolvePdfAObject(this.xref, owner.getRaw("Resources"));
    return absent(local) ? (fallback ?? null) : null;
  }

  inheritedDefault(resources, name) {
    const spaces =
      resources instanceof Dict
        ? resolvePdfAObject(this.xref, resources.getRaw("ColorSpace"))
        : resources;
    if (absent(spaces)) {
      return null;
    }
    return spaces instanceof Dict
      ? resolvePdfAObject(this.xref, spaces.getRaw(name))
      : UNREADABLE_PDF_A_OBJECT;
  }

  checkInheritedDefault(device, resources, path) {
    if (!device || absent(resources)) {
      return;
    }
    const name = device.substitute;
    const value = this.inheritedDefault(resources, name);
    if (!absent(value)) {
      // ISO 19005-3, 6.2.2 as clarified by PDF Association TechNote 0010 A028.
      const unreadable = value === UNREADABLE_PDF_A_OBJECT;
      this.note(
        EXPLICIT_RESOURCES,
        unreadable ? "unknown" : "fail",
        at(path, name),
        unreadable
          ? `The inherited /${name} substitution could not be resolved.`
          : `/${name} is used from inherited resources without an explicit local /Resources entry.`
      );
    }
  }

  checkGroupDefault(owner, resources, path) {
    if (absent(resources)) {
      return;
    }
    const group = this.get(owner, "Group");
    const space = group instanceof Dict ? this.get(group, "CS") : null;
    if (space instanceof Name) {
      this.checkInheritedDefault(
        DEVICES.get(space.name),
        resources,
        at(path, "Group/CS")
      );
    }
  }

  unknownInheritedDefaults(resources, path) {
    if (
      !absent(resources) &&
      [...DEVICES.values()].some(
        ({ substitute }) =>
          !absent(this.inheritedDefault(resources, substitute))
      )
    ) {
      this.note(
        EXPLICIT_RESOURCES,
        "unknown",
        path,
        "Incomplete graphics inspection could not establish whether an inherited default color space is used."
      );
    }
  }

  async paint(space, path, inheritedResources = null) {
    if (space?.pattern) {
      this.unknownInheritedDefaults(inheritedResources, path);
      this.unavailable(path, "Pattern content is outside this inspection.");
      return;
    }
    if (space === UNKNOWN || !space) {
      this.unknownInheritedDefaults(inheritedResources, path);
      this.unknown(
        path,
        "The color space used for painting could not be resolved."
      );
      return;
    }
    if (!space.device) {
      return;
    }
    this.counts.deviceUses++;
    // A caller's selected paint survives a Form invocation. Its default
    // substitution comes from the scope that originally selected the colour.
    const {
      device,
      resources,
      inheritedResources: selectionResources = inheritedResources,
    } = space;
    const raw = await this.checkDevice(
      device,
      resources,
      selectionResources,
      path
    );
    if (!absent(raw)) {
      await this.colorRules.use(raw, resources, at(path, device.substitute));
    }
  }

  async checkDevice(device, resources, selectionResources, path) {
    this.checkInheritedDefault(device, selectionResources, path);
    const raw = this.resource(resources, "ColorSpace", device.substitute);
    const alternative = absent(raw)
      ? null
      : await this.color(raw, resources, at(path, device.substitute));
    const hasDefault =
      !alternative?.forbiddenDefault &&
      alternative?.components === device.components;
    const hasOutput =
      typeof this.output === "string" &&
      (device.signature === "GRAY" || this.output === device.signature);
    if (hasDefault || hasOutput) {
      this.check(device.id, true, path);
    } else if (alternative === UNKNOWN || this.output === UNKNOWN) {
      this.note(
        device.id,
        "unknown",
        path,
        "A possible default color space or output profile could not be verified."
      );
    } else {
      this.note(
        device.id,
        "fail",
        path,
        "A device color was specified without a suitable default or PDF/A output profile."
      );
    }
    return raw;
  }

  async composite(state, kind, path, depth, ownMask = false) {
    const alpha = state[kind === "fill" ? "fillAlpha" : "strokeAlpha"];
    const mask = ownMask ? false : state.mask;
    const activeMask = !!mask && mask !== UNKNOWN;
    if (
      state.blend === true ||
      (typeof alpha === "number" && alpha < 1) ||
      activeMask
    ) {
      this.useTransparency(true, path);
    } else if (
      state.blend === UNKNOWN ||
      alpha === UNKNOWN ||
      mask === UNKNOWN
    ) {
      this.useTransparency(UNKNOWN, path);
    }
    if (!activeMask) {
      return;
    }
    if (this.forms.has(mask.stream)) {
      this.unavailable(path, "A soft-mask Form has a cyclic reference.");
      return;
    }
    if (!this.pageUse.masks.has(mask)) {
      this.pageUse.masks.add(mask);
      await this.xobject(
        mask.stream,
        mask.sourceState.pageResources,
        mask.sourceState,
        at(path, "SMask"),
        depth + 1
      );
    }
  }

  async paintObject(state, kind, path, depth) {
    this.colorRules.paint(state, kind, path);
    await this.composite(state, kind, path, depth);
    if (!state.ignoreColors || state[kind]?.pattern) {
      await this.paint(state[kind], path, state.inheritedResources);
    }
  }

  async xobject(raw, resources, state, path, depth) {
    const obj = this.resolve(raw);
    if (!(obj instanceof BaseStream)) {
      this.unavailable(path, "The invoked XObject could not be inspected.");
      return;
    }
    const type = this.get(obj.dict, "Subtype");
    if (isName(type, "Image")) {
      const mask = this.get(obj.dict, "ImageMask");
      if (mask !== true) {
        // ISO 32000-1, 8.6.7: OPM 1 concerns the current graphics
        // colour, not image samples or colours computed by a shading.
        await this.colorRules.use(
          this.get(obj.dict, "ColorSpace"),
          resources,
          at(path, "ColorSpace")
        );
        if (!absent(mask) && mask !== false) {
          this.colorRules.unknown(at(path, "ImageMask"));
        }
      } else {
        // Stencils paint with the current nonstroking colour.
        this.colorRules.paint(state, "fill", path);
      }
      const softMask = this.get(obj.dict, "SMask");
      if (softMask instanceof BaseStream) {
        const color = this.get(softMask.dict, "ColorSpace");
        if (!isName(color, "DeviceGray")) {
          await this.colorRules.use(
            color,
            resources,
            at(path, "SMask/ColorSpace")
          );
        }
      }
      if (
        mask === UNKNOWN ||
        !absent(this.get(obj.dict, "Alternates")) ||
        (!absent(softMask) &&
          (!(softMask instanceof BaseStream) ||
            !absent(this.get(softMask.dict, "SMask"))))
      ) {
        this.colorRules.unknown(
          path,
          "The image mask or alternate images could not be fully inspected."
        );
      }
      const ownMask = await this.transparency.image(
        obj.dict,
        resources,
        path,
        obj
      );
      const hardMask = this.get(obj.dict, "Mask");
      this.useTransparency(ownMask, path);
      if (
        hardMask === UNKNOWN ||
        (hardMask instanceof BaseStream &&
          this.get(hardMask.dict, "ImageMask") !== true)
      ) {
        this.colorRules.unknown(at(path, "Mask"));
      }
      if (hardMask === UNKNOWN) {
        this.useTransparency(UNKNOWN, path);
      }
      const overrides =
        ownMask !== false ||
        hardMask === UNKNOWN ||
        hardMask instanceof BaseStream ||
        Array.isArray(hardMask);
      await this.composite(state, "fill", path, depth, overrides);
      if (mask === UNKNOWN) {
        this.unknown(path, "The image stencil setting could not be read.");
      } else if (
        mask === true &&
        (!state.ignoreColors || state.fill?.pattern)
      ) {
        await this.paint(state.fill, path, state.inheritedResources);
      } else if (mask !== true && !state.ignoreColors) {
        await this.paint(
          await this.color(this.get(obj.dict, "ColorSpace"), resources, path),
          path,
          state.inheritedResources
        );
      }
      return;
    }
    await this.form(obj, type, state, path, depth);
  }

  async form(obj, type, state, path, depth) {
    const appearance = state === null;
    if (
      (!isName(type, "Form") && !(appearance && absent(type))) ||
      !absent(this.get(obj.dict, "Ref")) ||
      this.forms.has(obj) ||
      !this.take(path, depth)
    ) {
      this.unavailable(
        path,
        "The invoked Form is cyclic, external or unsupported."
      );
      return;
    }
    const entry = this.get(obj.dict, "Resources");
    this.usedForms.add(obj.dict.objId || obj);
    const local = absent(entry) ? state?.pageResources : entry;
    const inheritedResources = this.inheritedResources(
      obj.dict,
      state?.pageResources
    );
    // An appearance is independently composited and has its own resource scope.
    // Nested Forms in this scope cannot borrow resources from the page.
    state ??= this.initialState(local, null);
    await this.resources(local, at(path, "Resources"));
    this.forms.add(obj);
    try {
      let kind = "form";
      if (state.maskSubtype === "Alpha") {
        kind = "alpha-mask";
      } else if (state.maskSubtype === "Luminosity") {
        kind = "luminosity-mask";
      }
      await this.colorRules.group(obj.dict, local, path);
      const group = await this.transparency.group(obj.dict, local, path, kind);
      const child = { ...state, maskSubtype: null, inheritedResources };
      if (group.status !== "absent") {
        this.useTransparency(group.status === "pass" ? true : UNKNOWN, path);
        await this.composite(state, "fill", path, depth);
        Object.assign(child, OPAQUE);
        if (group.hasColor === true && !state.ignoreColors) {
          this.checkGroupDefault(obj.dict, inheritedResources, path);
          await this.paint(group.color, at(path, "Group/CS"));
        }
      }
      const bytes = await this.bytes(obj);
      if (bytes) {
        if (appearance) {
          this.transparency.counts.annotationAppearances++;
        }
        await this.content(bytes, local, child, path, depth);
      } else {
        this.unknownInheritedDefaults(inheritedResources, path);
        this.unavailable(path, "Form content could not be read.");
      }
    } finally {
      this.forms.delete(obj);
    }
  }

  async content(bytes, resources, state, path, depth) {
    if (!bytes.length) {
      return;
    }
    const stack = [],
      args = [];
    let inText = false,
      hasPath = false;
    try {
      const parser = new Parser({
        lexer: new Lexer(new Stream(bytes)),
        xref: null,
      });
      while (parser.buf1 !== EOF) {
        if (
          this.ops-- <= 0 ||
          (parser.buf1 instanceof Cmd && parser.buf1.cmd === "BI")
        ) {
          this.unknownInheritedDefaults(state.inheritedResources, path);
          this.unavailable(
            path,
            "Inline images or the operation limit prevent complete inspection."
          );
          return;
        }
        const token = parser.getObj();
        if (!(token instanceof Cmd)) {
          if (token instanceof Ref || args.length > 32) {
            throw new Error("Invalid operands");
          }
          args.push(token);
          continue;
        }
        const op = token.cmd,
          location = at(path, op);
        const definition = EvaluatorPreprocessor.opMap[op];
        if (
          !definition ||
          (definition.variableArgs
            ? args.length > definition.numArgs
            : args.length !== definition.numArgs)
        ) {
          throw new Error("Invalid operator");
        }
        if (op === "q") {
          if (stack.length >= MAX_DEPTH) {
            throw new Error("Graphics stack limit");
          }
          stack.push({ ...state });
        } else if (op === "Q") {
          if (!stack.length) {
            throw new Error("Unmatched graphics restore");
          }
          state = stack.pop();
        } else if (Object.hasOwn(SHORTCUTS, op)) {
          const kind = op === op.toUpperCase() ? "stroke" : "fill";
          const valid = args.every(Number.isFinite);
          const cmyk = await this.colorRules.device(
            DEVICES.get(SHORTCUTS[op]),
            resources,
            location,
            valid ? state : null
          );
          if (!valid) {
            this.unknown(location, "The device colour operands are invalid.");
            this.colorRules.unknown(
              location,
              "The device colour operands are invalid."
            );
          }
          state[kind + "CMYK"] = cmyk && valid;
          state[kind] = valid
            ? {
                device: DEVICES.get(SHORTCUTS[op]),
                resources,
                inheritedResources: state.inheritedResources,
              }
            : UNKNOWN;
        } else if (op === "cs" || op === "CS") {
          const kind = op === "cs" ? "fill" : "stroke";
          state[kind + "CMYK"] = await this.colorRules.use(
            args[0] instanceof Name ? args[0] : UNKNOWN,
            resources,
            location,
            state
          );
          const color = await this.color(args[0], resources, location);
          state[kind] = color?.device
            ? { ...color, inheritedResources: state.inheritedResources }
            : color;
        } else if (
          (op === "scn" || op === "SCN") &&
          args.at(-1) instanceof Name
        ) {
          this.colorRules.unknown(
            location,
            "Pattern content is outside this inspection."
          );
        } else if (["sc", "SC", "scn", "SCN"].includes(op)) {
          // Other spaces have already been checked by cs/CS or a shortcut.
          // The initial DeviceGray is implicit until a value is set or painted.
          const color = state[op[0] === "s" ? "fill" : "stroke"];
          if (color?.initial && !state.ignoreColors) {
            if (args.length === 1 && Number.isFinite(args[0])) {
              await this.checkDevice(
                color.device,
                color.resources,
                color.inheritedResources,
                location
              );
            } else {
              this.note(
                color.device.id,
                "unknown",
                location,
                "Invalid operands for the initial DeviceGray."
              );
            }
          }
        } else if (["m", "l", "c", "v", "y", "re"].includes(op)) {
          hasPath = true;
        } else if (op === "n" || FILL.has(op) || STROKE.has(op)) {
          if (hasPath && FILL.has(op)) {
            await this.paintObject(state, "fill", location, depth);
          }
          if (hasPath && STROKE.has(op)) {
            await this.paintObject(state, "stroke", location, depth);
          }
          hasPath = false;
        } else if (op === "Do") {
          const obj =
            args[0] instanceof Name
              ? this.resource(resources, "XObject", args[0].name)
              : UNKNOWN;
          await this.xobject(obj, resources, state, location, depth + 1);
        } else if (op === "sh") {
          await this.composite(state, "fill", location, depth);
          const shading =
            args[0] instanceof Name
              ? this.resource(resources, "Shading", args[0].name)
              : UNKNOWN;
          const dict = shading instanceof BaseStream ? shading.dict : shading;
          await this.colorRules.use(
            dict instanceof Dict ? this.get(dict, "ColorSpace") : UNKNOWN,
            resources,
            at(location, "ColorSpace")
          );
          this.unknown(location, "Shading colors are outside this inspection.");
        } else if (op === "BT" || op === "ET") {
          if (inText === (op === "BT")) {
            throw new Error("Invalid text boundary");
          }
          inText = op === "BT";
        } else if (op === "Tr") {
          state.mode =
            Number.isInteger(args[0]) && args[0] >= 0 && args[0] <= 7
              ? args[0]
              : UNKNOWN;
        } else if (op === "Tf") {
          state.font =
            args[0] instanceof Name
              ? this.resource(resources, "Font", args[0].name)
              : UNKNOWN;
        } else if (op === "gs") {
          const gs =
            args[0] instanceof Name
              ? this.resource(resources, "ExtGState", args[0].name)
              : UNKNOWN;
          if (!(gs instanceof Dict)) {
            Object.assign(state, {
              font: UNKNOWN,
              fillOverprint: UNKNOWN,
              strokeOverprint: UNKNOWN,
              overprintMode: UNKNOWN,
              blend: UNKNOWN,
              fillAlpha: UNKNOWN,
              strokeAlpha: UNKNOWN,
              mask: UNKNOWN,
            });
            this.unavailable(
              location,
              "The graphics state could not be inspected."
            );
          } else {
            this.colorRules.graphicsState(gs, state);
            const font = this.get(gs, "Font");
            if (!absent(font)) {
              state.font = Array.isArray(font)
                ? this.resolve(font[0])
                : UNKNOWN;
            }
            const delta = await this.transparency.graphicsState(
              gs,
              state.pageResources,
              location
            );
            const mask = delta.mask;
            if (mask === UNKNOWN) {
              this.colorRules.unknown(at(location, "SMask"));
            }
            if (mask && mask !== UNKNOWN) {
              // The mask source is evaluated with the graphics state at gs.
              mask.sourceState = {
                ...state,
                ...OPAQUE,
                maskSubtype: mask.subtype,
                ignoreColors: mask.subtype === "Alpha",
              };
            }
            Object.assign(state, delta);
          }
        } else if (TEXT.has(op)) {
          const shown = args.at(-1);
          const valid =
            op === "TJ"
              ? Array.isArray(shown) &&
                shown.every(
                  item => typeof item === "string" || Number.isFinite(item)
                )
              : typeof shown === "string";
          if (!valid || !inText) {
            throw new Error("Invalid text show");
          }
          if (
            (Array.isArray(shown) ? shown : [shown]).some(
              item => typeof item === "string" && item.length
            )
          ) {
            const font = state.font;
            const subtype =
              font instanceof Dict ? this.get(font, "Subtype") : null;
            // Text rendering modes do not suppress a Type 3 glyph program
            // (ISO 32000-1, 9.3.6). Its colour operators remain uninspected.
            if (state.mode === 3 || state.mode === 7) {
              if (!(subtype instanceof Name) || isName(subtype, "Type3")) {
                this.colorRules.unknown(
                  location,
                  "Type 3 colour operations could not be excluded."
                );
              }
            } else if (
              state.mode === UNKNOWN ||
              !(subtype instanceof Name) ||
              isName(subtype, "Type3")
            ) {
              this.unknownInheritedDefaults(state.inheritedResources, location);
              if (isName(subtype, "Type3")) {
                this.unknownInheritedDefaults(
                  this.inheritedResources(font, state.pageResources),
                  location
                );
              }
              this.unavailable(
                location,
                "The text rendering mode or Type 3 graphics are outside this inspection."
              );
            } else {
              const base = state.mode % 4;
              if (base === 0 || base === 2) {
                await this.paintObject(state, "fill", location, depth);
              }
              if (base === 1 || base === 2) {
                await this.paintObject(state, "stroke", location, depth);
              }
            }
          }
        }
        args.length = 0;
      }
      if (args.length || inText || stack.length) {
        this.unknownInheritedDefaults(state.inheritedResources, path);
        this.unavailable(
          path,
          "The content stream ended in an incomplete graphics state."
        );
      }
    } catch (error) {
      if (error instanceof MissingDataException) {
        throw error;
      }
      this.unknownInheritedDefaults(state.inheritedResources, path);
      this.unavailable(
        path,
        "Unsupported or malformed content prevented complete graphics inspection."
      );
    }
  }

  async page(raw, inherited, path, depth) {
    if (!this.take(path, depth)) {
      this.transparency.unknown(
        path,
        "The page traversal reached its limit.",
        true
      );
      return;
    }
    const node = this.resolve(raw);
    if (!(node instanceof Dict) || this.pageNodes.has(node)) {
      this.unavailable(path, "The page tree could not be fully inspected.");
      return;
    }
    this.pageNodes.add(node);
    const entry = this.get(node, "Resources");
    const resources = absent(entry) ? inherited : entry;
    const type = this.get(node, "Type");
    if (isName(type, "Pages")) {
      const kids = this.get(node, "Kids");
      if (!Array.isArray(kids) || kids.length > MAX_ITEMS) {
        this.unavailable(
          path,
          "The page-tree children could not be inspected."
        );
        return;
      }
      for (let i = 0; i < kids.length; i++) {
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
      this.unavailable(path, "A page dictionary could not be resolved.");
      return;
    }
    this.counts.pages++;
    const inheritedResources = this.inheritedResources(node, inherited);
    this.pageUse = {
      transparent: false,
      location: null,
      masks: new Set(),
    };
    try {
      await this.colorRules.group(node, resources, path);
      const group = await this.transparency.group(
        node,
        resources,
        path,
        "page"
      );
      if (group.hasColor === true) {
        this.checkGroupDefault(node, inheritedResources, path);
        await this.paint(group.color, at(path, "Group/CS"));
      }
      await this.pageContents(node, resources, inheritedResources, path, depth);
      await this.annotations(node, at(path, "Annots"), depth + 1);
      this.transparency.page(
        group,
        this.pageUse.transparent,
        this.output,
        this.pageUse.location ?? path
      );
    } finally {
      this.pageUse = null;
    }
  }

  initialState(
    resources,
    pageResources = resources,
    inheritedResources = null
  ) {
    const gray = {
      initial: true,
      device: DEVICES.get("DeviceGray"),
      resources,
      inheritedResources,
    };
    return {
      ...OPAQUE,
      fill: gray,
      stroke: gray,
      fillCMYK: false,
      strokeCMYK: false,
      fillOverprint: false,
      strokeOverprint: false,
      overprintMode: 0,
      mode: 0,
      font: null,
      pageResources,
      inheritedResources,
    };
  }

  isButtonWidget(annotation) {
    if (!isName(this.get(annotation, "Subtype"), "Widget")) {
      return false;
    }
    let field = annotation;
    for (let depth = 0; field instanceof Dict && depth <= MAX_DEPTH; depth++) {
      const type = this.get(field, "FT");
      if (!absent(type)) {
        return isName(type, "Btn");
      }
      field = this.get(field, "Parent");
    }
    return false;
  }

  async appearance(raw, path, depth) {
    const stream = this.resolve(raw);
    if (!(stream instanceof BaseStream)) {
      this.unavailable(
        path,
        "The normal annotation appearance is not a readable stream."
      );
      return;
    }
    await this.form(
      stream,
      this.get(stream.dict, "Subtype"),
      null,
      path,
      depth
    );
  }

  async annotation(annotation, path, depth) {
    if (!(annotation instanceof Dict)) {
      this.unavailable(path, "The annotation dictionary could not be read.");
      return;
    }
    const ap = this.get(annotation, "AP");
    if (absent(ap)) {
      if (
        !absent(this.get(annotation, "CA")) ||
        !absent(this.get(annotation, "C")) ||
        !absent(this.get(annotation, "IC"))
      ) {
        this.unavailable(
          path,
          "The annotation has no stored appearance to inspect."
        );
      }
      return;
    }
    path = at(path, "AP");
    if (!(ap instanceof Dict)) {
      this.unavailable(
        path,
        "The annotation appearance dictionary could not be read."
      );
      return;
    }
    // PDF/A permits only the normal appearance here. The document rules
    // inspect additional appearance keys separately.
    if (!absent(this.get(ap, "R")) || !absent(this.get(ap, "D"))) {
      this.colorRules.unknown(
        path,
        "Additional annotation appearances are outside this inspection."
      );
    }
    const normal = this.get(ap, "N");
    path = at(path, "N");
    if (!(normal instanceof Dict)) {
      await this.appearance(normal, path, depth + 1);
      return;
    }
    const selected = this.get(annotation, "AS");
    if (
      !this.isButtonWidget(annotation) ||
      !(selected instanceof Name) ||
      !(this.get(normal, selected.name) instanceof BaseStream)
    ) {
      this.unavailable(
        path,
        "A normal button appearance state could not be established."
      );
      return;
    }
    // Every defined normal button state can be displayed or printed.
    let states = 0;
    for (const [name, raw] of normal.getRawEntries()) {
      if (++states > MAX_ITEMS || this.items <= 0) {
        this.unavailable(
          path,
          "The appearance state inspection reached its limit."
        );
        return;
      }
      await this.appearance(raw, at(path, name), depth + 1);
    }
  }

  async annotations(node, path, depth) {
    const entries = this.get(node, "Annots");
    if (absent(entries)) {
      return;
    }
    if (!Array.isArray(entries) || entries.length > MAX_ITEMS) {
      this.unavailable(path, "The page annotations could not be fully read.");
      return;
    }
    for (let i = 0; i < entries.length; i++) {
      const location = path + "[" + i + "]";
      if (!this.take(location, depth)) {
        this.unavailable(
          location,
          "The annotation inspection reached its limit."
        );
        return;
      }
      await this.annotation(this.resolve(entries[i]), location, depth);
    }
  }

  async pageContents(node, resources, inheritedResources, path, depth) {
    await this.resources(resources, at(path, "Resources"));
    const contents = this.get(node, "Contents");
    if (absent(contents)) {
      return;
    }
    const streams = Array.isArray(contents) ? contents : [contents];
    if (streams.length > MAX_ITEMS) {
      this.unknownInheritedDefaults(inheritedResources, path);
      this.unavailable(path, "The page contains too many content streams.");
      return;
    }
    const parts = [];
    let length = 0;
    for (const stream of streams) {
      const bytes = await this.bytes(this.resolve(stream));
      if (!bytes || (length += bytes.length) > MAX_BYTES) {
        this.unknownInheritedDefaults(inheritedResources, path);
        this.unavailable(path, "The complete page content could not be read.");
        return;
      }
      parts.push(bytes);
    }
    const combined = parts.length === 1 ? parts[0] : new Uint8Array(length);
    if (parts.length !== 1) {
      let offset = 0;
      for (const bytes of parts) {
        combined.set(bytes, offset);
        offset += bytes.length;
      }
    }
    await this.content(
      combined,
      resources,
      this.initialState(resources, resources, inheritedResources),
      at(path, "Contents"),
      depth
    );
  }

  finish() {
    return {
      checks: [
        ...RULES.map(
          id =>
            this.results.get(id) ?? {
              id,
              status: "not-applicable",
              location: "",
              detail: "No applicable color evidence in the inspected scope.",
            }
        ),
        ...this.colorRules.checks(),
      ],
      counts: this.counts,
    };
  }

  resourceDefaults() {
    const finding = this.results.get(EXPLICIT_RESOURCES);
    return finding ? [finding] : [];
  }
}

async function inspectPdfAGraphics(xref, trusted) {
  const inspection = new ColorInspection(xref);
  const catalog =
    trusted && !xref.encrypt ? inspection.get(xref.trailer, "Root") : null;
  if (!(catalog instanceof Dict)) {
    inspection.colorRules.unknown(
      "/Root",
      "The original document color objects could not be established."
    );
    inspection.unknown(
      "/Root",
      "The original document color objects could not be established.",
      RULES
    );
    inspection.transparency.unknown(
      "/Root",
      "The original transparency objects could not be established.",
      true
    );
  } else {
    await inspection.intents(catalog);
    await inspection.page(catalog.getRaw("Pages"), null, "/Root/Pages", 0);
  }
  return {
    colors: inspection.finish(),
    transparency: inspection.transparency.finish(),
    usedForms: inspection.usedForms,
    maskForms: inspection.transparency.maskForms,
    resourceDefaults: inspection.resourceDefaults(),
    readJpx: source => inspection.transparency.readJpx(source),
  };
}

export { inspectPdfAGraphics };
