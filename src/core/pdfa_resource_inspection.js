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
import { GraphicsStateInspection } from "./pdfa_graphics_state_inspection.js";
import { UNREADABLE_PDF_A_OBJECT } from "./pdfa_object_inspection.js";

const EXPLICIT_RESOURCES = "6.2.2-2";
const RANK = { pass: 1, unknown: 2, fail: 3 };
const OPERAND_RESOURCES = new Map([
  ["Tf", "Font"],
  ["Do", "XObject"],
  ["gs", "ExtGState"],
  ["sh", "Shading"],
  ["cs", "ColorSpace"],
  ["CS", "ColorSpace"],
  ["DP", "Properties"],
  ["BDC", "Properties"],
]);
const DEVICE_COLOR_SPACES = new Set(["DeviceGray", "DeviceRGB", "DeviceCMYK"]);
const INLINE_DEVICE_COLOR_SPACES = new Set([
  ...DEVICE_COLOR_SPACES,
  "G",
  "RGB",
  "CMYK",
]);
const absent = value => value === undefined || value === null;

function isResource(group, value) {
  switch (group) {
    case "XObject":
      return value instanceof BaseStream;
    case "ColorSpace":
      return value instanceof Name || Array.isArray(value);
    case "Pattern":
    case "Shading":
      return value instanceof BaseStream || value instanceof Dict;
    default:
      return value instanceof Dict;
  }
}

class PdfAResourceInspection {
  constructor(resolve, usedForms) {
    this.resolve = resolve;
    this.used = new Set(usedForms);
    this.scopes = new Map();
    this.graphics = new GraphicsStateInspection(resolve);
  }

  scope(owner, usageEstablished, glyph) {
    // Each Type 3 procedure uses the resources of its owning font, but
    // applicability depends on which glyph is shown.
    const ownerIdentity = owner.objId || owner;
    const identity = glyph ? {} : ownerIdentity;
    if (usageEstablished) {
      this.used.add(identity);
    }
    let scope = this.scopes.get(identity);
    if (!scope) {
      // ISO WG decisions A002/A003 require a local dictionary for these
      // lookups, even where an ordinary PDF renderer may inherit one.
      scope = {
        glyphFont: glyph ? ownerIdentity : null,
        resources: this.resolve(owner.getRaw("Resources")),
        dependencies: new Set(),
        xobjects: new Map(),
        referenced: new Set(),
        finding: null,
      };
      this.scopes.set(identity, scope);
    }
    return scope;
  }

  note(scope, status, location, detail) {
    if (!scope.finding || RANK[status] > RANK[scope.finding.status]) {
      scope.finding = { id: EXPLICIT_RESOURCES, status, location, detail };
    }
  }

  reference(scope, group, name, location, associatedFiles = false) {
    // ISO 19005-3 Annex E: /AF /key BDC names an array of file specs.
    // The same key used by DP or a different BDC tag still requires a Dict.
    const key = `${associatedFiles ? "AF" : group}/${name.name}`;
    if (scope.referenced.has(key)) {
      return;
    }
    scope.referenced.add(key);
    const { resources } = scope;
    const category =
      resources instanceof Dict ? this.resolve(resources.getRaw(group)) : null;
    const value =
      category instanceof Dict
        ? this.resolve(category.getRaw(name.name))
        : null;
    const path = `/Resources/${group}/${name.name.slice(0, 127)}`;
    if (group === "XObject") {
      scope.xobjects.set(value, location);
    } else if (group === "ExtGState" || group === "Pattern") {
      this.graphics.resource(scope, group, value, location + " " + path);
    }
    if ([resources, category, value].includes(UNREADABLE_PDF_A_OBJECT)) {
      this.note(scope, "unknown", location, `${path} could not be resolved.`);
    } else if (
      associatedFiles ? !Array.isArray(value) : !isResource(group, value)
    ) {
      this.note(
        scope,
        "fail",
        location,
        `No resource of the expected type is defined locally at ${path}.`
      );
    } else {
      this.note(
        scope,
        "pass",
        location,
        `Resource ${path} is defined locally.`
      );
      // Discover explicit calls even where the rendering-oriented pass could
      // not follow them, for example after an inline image.
      if (group === "XObject" || group === "Pattern" || group === "Font") {
        const dict = value instanceof BaseStream ? value.dict : value;
        if (dict instanceof Dict) {
          scope.dependencies.add(dict.objId || dict);
        }
      }
    }
  }

  operator(scope, operator, operands, location) {
    if (operator === "ri") {
      this.graphics.intent(
        scope,
        operands.length === 1 && !absent(operands[0])
          ? operands[0]
          : UNREADABLE_PDF_A_OBJECT,
        location
      );
      return;
    }
    if (operator === "SCN" || operator === "scn") {
      const last = operands.at(-1);
      if (last instanceof Name) {
        this.reference(scope, "Pattern", last, location);
      }
      return;
    }
    const group = OPERAND_RESOURCES.get(operator);
    if (!group) {
      return;
    }
    const property = group === "Properties";
    const name = operands[property ? 1 : 0];
    if (
      operands.length !== (property || operator === "Tf" ? 2 : 1) ||
      (!(name instanceof Name) && !(property && name instanceof Dict))
    ) {
      this.note(
        scope,
        "unknown",
        location,
        `The resource operand of ${operator} could not be established.`
      );
      if (operator === "gs") {
        this.graphics.resource(scope, group, UNREADABLE_PDF_A_OBJECT, location);
      } else if (operator === "Do") {
        scope.xobjects.set(UNREADABLE_PDF_A_OBJECT, location);
      }
    } else if (
      name instanceof Name &&
      (group !== "ColorSpace" ||
        (!DEVICE_COLOR_SPACES.has(name.name) && name.name !== "Pattern"))
    ) {
      this.reference(
        scope,
        group,
        name,
        location,
        operator === "BDC" && isName(operands[0], "AF")
      );
    }
  }

  inlineImage(scope, dict, location) {
    const short = dict.getRaw("CS");
    const full = dict.getRaw("ColorSpace");
    const space = short ?? full;
    if (absent(space)) {
      return;
    }
    if (!absent(short) && !absent(full) && short !== full) {
      this.note(
        scope,
        "unknown",
        location,
        "Conflicting inline image color spaces."
      );
    } else if (space instanceof Name) {
      if (!INLINE_DEVICE_COLOR_SPACES.has(space.name)) {
        this.reference(scope, "ColorSpace", space, location);
      }
    } else if (
      !Array.isArray(space) ||
      space.length !== 4 ||
      !(space[0] instanceof Name) ||
      !["Indexed", "I"].includes(space[0].name) ||
      !(space[1] instanceof Name) ||
      !INLINE_DEVICE_COLOR_SPACES.has(space[1].name) ||
      !Number.isInteger(space[2]) ||
      space[2] < 0 ||
      space[2] > 255 ||
      typeof space[3] !== "string"
    ) {
      this.note(
        scope,
        "unknown",
        location,
        "The inline image color space could not be established."
      );
    }
  }

  finish() {
    let result = null;
    // Set iteration also visits newly added dependencies. Cycles are inert.
    for (const identity of this.used) {
      const scope = this.scopes.get(identity);
      if (!scope) {
        continue;
      }
      for (const dependency of scope.dependencies) {
        this.used.add(dependency);
      }
      const { finding } = scope;
      if (finding && (!result || RANK[finding.status] > RANK[result.status])) {
        result = finding;
      }
    }
    if (result?.status !== "fail") {
      for (const [identity, { glyphFont, finding }] of this.scopes) {
        if (
          glyphFont &&
          this.used.has(glyphFont) &&
          !this.used.has(identity) &&
          finding &&
          finding.status !== "pass"
        ) {
          return {
            id: EXPLICIT_RESOURCES,
            status: "unknown",
            location: finding.location,
            detail:
              "The use of a Type 3 glyph with an unresolved resource check could not be established.",
          };
        }
      }
    }
    return result;
  }
}

export { EXPLICIT_RESOURCES, PdfAResourceInspection };
