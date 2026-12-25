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

import { Dict, isName, Name } from "./primitives.js";
import { BaseStream } from "./base_stream.js";
import { escapePDFName } from "./core_utils.js";
import { FlateStream } from "./flate_stream.js";
import { isArrayEqual } from "../shared/util.js";
import { Stream } from "./stream.js";

const LIMIT = "6.1.13-9",
  COLORANTS = "6.2.4.4-1",
  CONSISTENCY = "6.2.4.4-2";
const RANK = { pass: 1, unknown: 2, fail: 3 };
const NON_SPOT = new Set(["None", "Cyan", "Magenta", "Yellow", "Black"]);
const ENCODING_KEYS = new Set(["Length", "Filter", "DecodeParms", "DL"]);
const COMPONENTS = new Map([
  ["DeviceGray", 1],
  ["DeviceRGB", 3],
  ["DeviceCMYK", 4],
  ["CalGray", 1],
  ["CalRGB", 3],
  ["Lab", 3],
]);
const absent = value => value === undefined || value === null;

function equal(left, right) {
  if (left === right) {
    return true;
  }
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return isArrayEqual(left, right);
  }
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((item, index) => equal(item, right[index]))
  );
}

// ISO 19005-3, 6.2.4.4 compares PDF objects, not colour values sampled from
// functions. Keep the two operands independent so an unreadable tint cannot
// conceal a proven mismatch between two alternate spaces, or vice versa.
class PdfASpotInspection {
  constructor(host, unknown) {
    this.host = host;
    this.unknown = unknown;
    this.results = new Map();
    this.definitions = new Map();
    this.items = 65536;
    this.characters = 4 * 1024 * 1024;
    this.streamBytes = 16 * 1024 * 1024;
  }

  checks() {
    return [...this.results.values()];
  }

  note(id, status, location, detail) {
    if (RANK[status] > (RANK[this.results.get(id)?.status] ?? 0)) {
      this.results.set(id, { id, status, location, detail });
    }
  }

  // ISO 32000-1, 8.6.6.5, Tables 71 and 72. Additional process
  // component names can be arbitrary. Do not infer them from the alternate.
  processNames(attributes) {
    const { host } = this;
    if (!absent(attributes) && !(attributes instanceof Dict)) {
      return null;
    }
    const process = host.get(attributes, "Process");
    if (absent(process)) {
      return new Set();
    }
    if (!(process instanceof Dict)) {
      return null;
    }
    const names = host.get(process, "Components");
    const space = host.get(process, "ColorSpace");
    const type = Array.isArray(space) ? host.resolve(space[0]) : space;
    if (!(type instanceof Name) || !Array.isArray(names)) {
      return null;
    }
    let count = COMPONENTS.get(type.name);
    if (type.name === "ICCBased" && Array.isArray(space)) {
      const profile = host.resolve(space[1]);
      if (profile instanceof BaseStream) {
        count = host.get(profile.dict, "N");
      }
    }
    if (![1, 3, 4].includes(count) || count !== names.length) {
      return null;
    }
    const result = new Set();
    for (const raw of names) {
      const item = host.resolve(raw);
      if (!(item instanceof Name) || result.has(item.name)) {
        return null;
      }
      result.add(item.name);
    }
    return result;
  }

  deviceN(space, path) {
    const { host } = this;
    const names = host.resolve(space[1]);
    if (!Array.isArray(names) || !names.length) {
      for (const id of [LIMIT, COLORANTS]) {
        this.note(
          id,
          "unknown",
          path,
          "The DeviceN names array is unavailable or empty."
        );
      }
      return;
    }
    // Count components, including repeated /None placeholders.
    this.note(
      LIMIT,
      names.length > 32 ? "fail" : "pass",
      path,
      "The DeviceN names array contains " +
        names.length +
        " components (maximum 32)."
    );
    if ((this.items -= names.length) < 0) {
      this.note(
        COLORANTS,
        "unknown",
        path,
        "The colourant inspection limit was reached."
      );
      return;
    }
    const attributes = host.resolve(space[4]);
    const process = this.processNames(attributes);
    const entries =
      attributes instanceof Dict || absent(attributes)
        ? host.get(attributes, "Colorants")
        : this.unknown;
    for (const raw of names) {
      const name = host.resolve(raw);
      if (!(name instanceof Name) || name.name === "All") {
        this.note(
          COLORANTS,
          "unknown",
          path,
          "A DeviceN component could not be classified."
        );
        continue;
      }
      if (NON_SPOT.has(name.name) || process?.has(name.name)) {
        continue;
      }
      const location =
        path + "/Colorants/" + escapePDFName(name.name.slice(0, 127));
      const value =
        entries instanceof Dict ? host.get(entries, name.name) : entries;
      const family = Array.isArray(value) ? host.resolve(value[0]) : null;
      const key = Array.isArray(value) ? host.resolve(value[1]) : null;
      if ([value, family, key].includes(this.unknown)) {
        this.note(
          COLORANTS,
          "unknown",
          location,
          "A colourant definition could not be resolved."
        );
      } else if (
        !(entries instanceof Dict) ||
        !isName(family, "Separation") ||
        !isName(key, name.name) ||
        value.length !== 4
      ) {
        this.note(
          COLORANTS,
          process ? "fail" : "unknown",
          location,
          process
            ? "A spot colour has no matching Separation entry in Colorants."
            : "The process colour components could not be established."
        );
      }
    }
    this.note(
      COLORANTS,
      "pass",
      path,
      "All required spot colour definitions are present."
    );
  }

  // host.bytes is bounded and returns only raw or Flate-decoded data.
  // Never compare bytes left untouched by a recovery/unsupported filter.
  async decoded(stream) {
    const { host } = this;
    const { dict } = stream;
    if (!(dict instanceof Dict) || !absent(host.get(dict, "DP"))) {
      return null;
    }
    let filter = host.get(dict, "Filter");
    let params = host.get(dict, "DecodeParms");
    if (Array.isArray(filter) && filter.length === 1) {
      filter = host.resolve(filter[0]);
    }
    if (Array.isArray(params) && params.length === 1) {
      params = host.resolve(params[0]);
    }
    if (absent(filter)) {
      if (!(stream instanceof Stream) || !absent(params)) {
        return null;
      }
    } else {
      if (!isName(filter, "FlateDecode") || !(stream instanceof FlateStream)) {
        return null;
      }
      if (!absent(params)) {
        if (!(params instanceof Dict)) {
          return null;
        }
        const predictor = host.get(params, "Predictor");
        if (!absent(predictor) && predictor !== 1) {
          return null;
        }
      }
    }
    const bytes = await host.bytes(stream);
    return bytes && (this.streamBytes -= bytes.length) >= 0 ? bytes : null;
  }

  // Typed structural snapshots preserve array order and string/name
  // distinctions. Resolve references at every level. Limit total work as
  // well as recursion so cyclic and exponentially shared graphs stay open.
  async snapshot(raw, depth = 0) {
    const { host, unknown } = this;
    if (depth > 24 || --this.items < 0) {
      return unknown;
    }
    const value = host.resolve(raw);
    if (
      value === null ||
      typeof value === "boolean" ||
      Number.isFinite(value)
    ) {
      return value;
    }
    if (value instanceof Name || typeof value === "string") {
      const name = value instanceof Name;
      const text = name ? value.name : value;
      if ((this.characters -= text.length) < 0) {
        return unknown;
      }
      return name ? ["name", text] : text;
    }
    if (Array.isArray(value)) {
      if (value.length > this.items) {
        return unknown;
      }
      const parts = ["array"];
      for (const item of value) {
        const part = await this.snapshot(item, depth + 1);
        if (part === unknown) {
          return unknown;
        }
        parts.push(part);
      }
      return parts;
    }
    const stream = value instanceof BaseStream;
    const dict = stream ? value.dict : value;
    if (!(dict instanceof Dict) || dict.size > this.items) {
      return unknown;
    }
    const parts = [stream ? "stream" : "dict"];
    if (stream) {
      const bytes = await this.decoded(value);
      if (!bytes) {
        return unknown;
      }
      parts.push(bytes);
    }
    for (const key of [...dict.getKeys()].sort()) {
      if (stream && ENCODING_KEYS.has(key)) {
        continue;
      }
      if ((this.characters -= key.length) < 0) {
        return unknown;
      }
      const part = await this.snapshot(dict.getRaw(key), depth + 1);
      if (part === unknown) {
        return unknown;
      }
      // A null-valued dictionary entry is equivalent to an absent key.
      if (part !== null) {
        parts.push(key, part);
      }
    }
    return parts;
  }

  async separation(space, path) {
    const { host, unknown } = this;
    const name = host.resolve(space[1]);
    if (!(name instanceof Name) || space.length !== 4 || --this.items < 0) {
      this.note(
        CONSISTENCY,
        "unknown",
        path,
        "The Separation array could not be established within the inspection limits."
      );
      return;
    }
    const reference = this.definitions.get(name.name) ?? {};
    this.definitions.set(name.name, reference);
    for (const [index, key] of [
      [2, "alternateSpace"],
      [3, "tintTransform"],
    ]) {
      const value = host.resolve(space[index]);
      const usable =
        index === 2
          ? value instanceof Name || Array.isArray(value)
          : value instanceof Dict || value instanceof BaseStream;
      const part = usable ? await this.snapshot(value) : unknown;
      if (part === unknown) {
        this.note(
          CONSISTENCY,
          "unknown",
          path,
          "The Separation " + key + " could not be compared."
        );
      } else if (reference[key] === undefined) {
        reference[key] = { part, path };
      } else if (!equal(reference[key].part, part)) {
        this.note(
          CONSISTENCY,
          "fail",
          path,
          `Separation /${escapePDFName(name.name.slice(0, 127))} has a different ${key} than at ${reference[key].path}.`
        );
      }
    }
    this.note(
      CONSISTENCY,
      "pass",
      path,
      "No conflicting Separation definitions were found."
    );
  }
}

export { PdfASpotInspection };
