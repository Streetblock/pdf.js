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
import { UNREADABLE_PDF_A_OBJECT as UNKNOWN } from "./pdfa_object_inspection.js";

const TR = "6.2.5-1",
  TR2 = "6.2.5-2",
  HTP = "6.2.5-3";
const TYPE = "6.2.5-4",
  NAMED = "6.2.5-5",
  TRANSFER = "6.2.5-6";
const INTENT = "6.2.6-1";
const HALFTONES = [TYPE, NAMED, TRANSFER];
const GRAPHICS_STATE_RULES = [TR, TR2, HTP, ...HALFTONES, INTENT];
const INTENTS = new Set([
  "RelativeColorimetric",
  "AbsoluteColorimetric",
  "Perceptual",
  "Saturation",
]);
const PROCESS = new Set(["Cyan", "Magenta", "Yellow", "Black"]);
const RANK = { pass: 1, unknown: 2, fail: 3 };
const absent = value => value === undefined || value === null;

function checked(value, valid) {
  if (value === UNKNOWN) {
    return "unknown";
  }
  return valid ? "pass" : "fail";
}

function renderingIntentStatus(value) {
  if (value === UNKNOWN) {
    return "unknown";
  }
  if (absent(value)) {
    return "not-applicable";
  }
  return value instanceof Name && INTENTS.has(value.name) ? "pass" : "fail";
}

// Record findings per content owner. A named resource in an unreferenced
// Form cannot by itself prove a failure in the rendered document.
class GraphicsStateInspection {
  constructor(resolve) {
    this.resolve = resolve;
    this.remaining = 32768;
    this.byScope = new Map();
  }

  note(scope, id, status, location, detail) {
    if (status === "not-applicable") {
      return;
    }
    let findings = this.byScope.get(scope);
    if (!findings) {
      this.byScope.set(scope, (findings = new Map()));
    }
    if (!findings.has(id) || RANK[findings.get(id).status] < RANK[status]) {
      if (status === "pass") {
        detail = "Requirement checked.";
      } else if (status === "unknown") {
        detail = "Incomplete graphics state evidence.";
      }
      findings.set(id, { id, status, location, detail });
    }
  }

  incomplete(scope, ids, path) {
    for (const id of ids) {
      this.note(scope, id, "unknown", path);
    }
  }

  intent(scope, value, path) {
    this.note(
      scope,
      INTENT,
      renderingIntentStatus(value),
      path,
      "Expected a standard rendering intent name."
    );
  }

  resource(scope, group, value, path) {
    if (
      group === "Pattern" &&
      (value instanceof BaseStream || value instanceof Dict)
    ) {
      const dict = value instanceof BaseStream ? value.dict : value;
      const type = this.resolve(dict.getRaw("PatternType"));
      if (type === 1) {
        return; // The content walker handles tiling patterns separately.
      }
      value = type === 2 ? this.resolve(dict.getRaw("ExtGState")) : UNKNOWN;
      if (absent(value)) {
        return;
      }
      path += "/ExtGState";
    }
    if (!(value instanceof Dict) || --this.remaining < 0) {
      this.incomplete(scope, GRAPHICS_STATE_RULES, path);
      return;
    }
    // /TR in a soft mask is a different entry with its own semantics.
    for (const [key, id] of [
      ["TR", TR],
      ["TR2", TR2],
      ["HTP", HTP],
    ]) {
      const entry = this.resolve(value.getRaw(key));
      const valid = absent(entry) || (id === TR2 && isName(entry, "Default"));
      this.note(
        scope,
        id,
        checked(entry, valid),
        path + "/" + key,
        id === TR2
          ? "Only /Default is allowed for /TR2."
          : "Forbidden graphics state entry /" + key + "."
      );
    }
    this.intent(scope, this.resolve(value.getRaw("RI")), path + "/RI");
    const ht = this.resolve(value.getRaw("HT"));
    if (!absent(ht) && !isName(ht, "Default")) {
      this.halftone(scope, ht, path + "/HT", null);
    }
  }

  halftone(scope, value, path, colorant) {
    const dict = value instanceof BaseStream ? value.dict : value;
    if (!(dict instanceof Dict)) {
      this.incomplete(scope, HALFTONES, path);
      return;
    }
    const type = this.resolve(dict.getRaw("HalftoneType"));
    const name = this.resolve(dict.getRaw("HalftoneName"));
    this.note(
      scope,
      TYPE,
      checked(type, type === 1 || type === 5),
      path + "/HalftoneType",
      "Expected halftone type 1 or 5."
    );
    this.note(
      scope,
      NAMED,
      checked(name, absent(name)),
      path + "/HalftoneName",
      "HalftoneName is forbidden."
    );
    if (type === UNKNOWN || (type === 5 && colorant !== null)) {
      // A component must not itself be a multi-component halftone.
      this.incomplete(scope, HALFTONES, path);
      return;
    }
    // The /Default component is exempt. For spot colours the transfer
    // function is required. Process colours and standalone halftones omit it.
    const transfer = this.resolve(dict.getRaw("TransferFunction"));
    const valid =
      absent(transfer) === (colorant === null || PROCESS.has(colorant));
    this.note(
      scope,
      TRANSFER,
      colorant === "Default" ? "pass" : checked(transfer, valid),
      path + "/TransferFunction",
      "Transfer function presence conflicts with the halftone colorant."
    );
    if (type !== 5) {
      return;
    }
    for (const [key, raw] of dict.getRawEntries()) {
      if (--this.remaining < 0) {
        this.incomplete(scope, HALFTONES, path);
        return;
      }
      if (
        ["Type", "HalftoneType", "HalftoneName", "TransferFunction"].includes(
          key
        )
      ) {
        continue;
      }
      const child = this.resolve(raw);
      if (!absent(child)) {
        this.halftone(scope, child, path + "/" + key.slice(0, 127), key);
      }
    }
  }

  finish(resources, note) {
    for (const [identity, scope] of resources.scopes) {
      const findings = this.byScope.get(scope);
      if (!findings) {
        continue;
      }
      const used = resources.used.has(identity);
      if (!used && !(scope.glyphFont && resources.used.has(scope.glyphFont))) {
        continue;
      }
      for (const { id, status, location, detail } of findings.values()) {
        if (used) {
          note(id, status, location, detail);
        } else if (status !== "pass") {
          note(
            id,
            "unknown",
            location,
            "Use of this Type 3 glyph is not established."
          );
        }
      }
    }
  }
}

export { GRAPHICS_STATE_RULES, GraphicsStateInspection, renderingIntentStatus };
