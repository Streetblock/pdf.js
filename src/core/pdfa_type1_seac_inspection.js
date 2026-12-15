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

import { StandardEncoding } from "./encodings.js";

const CHARACTER_SPACE = [-2000, -2000, 2000, 2000];

function combineBounds(base, accent, dx, dy) {
  if (!accent) {
    return base;
  }
  const placed = [
    accent[0] + dx,
    accent[1] + dy,
    accent[2] + dx,
    accent[3] + dy,
  ];
  if (!base) {
    return placed;
  }
  return [
    Math.min(base[0], placed[0]),
    Math.min(base[1], placed[1]),
    Math.max(base[2], placed[2]),
    Math.max(base[3], placed[3]),
  ];
}

function contains(bounds, outline) {
  return (
    !outline ||
    (bounds[0] <= outline[0] &&
      bounds[1] <= outline[1] &&
      bounds[2] >= outline[2] &&
      bounds[3] >= outline[3])
  );
}

// Adobe Type 1 Font Format, section 6.4. Components are resolved through the
// original Type 1 encoding, independently of any PDF Encoding overrides.
function inspectPdfAType1Seac(
  { asb, adx, ady, base, accent, metrics },
  { encoding, glyphs, fontBBox, paintType },
  inspectComponent
) {
  const baseName = StandardEncoding[base];
  const accentName = StandardEncoding[accent];
  if (
    !baseName ||
    !accentName ||
    !glyphs.has(baseName) ||
    !glyphs.has(accentName)
  ) {
    return { status: "fail" };
  }
  if (!encoding) {
    return { status: "unknown" };
  }
  if (encoding[base] !== baseName || encoding[accent] !== accentName) {
    return { status: "fail" };
  }
  const baseOutline = inspectComponent(baseName);
  const accentOutline = inspectComponent(accentName);
  if (baseOutline.status === "fail" || accentOutline.status === "fail") {
    return { status: "fail" };
  }
  if (!baseOutline.metrics || !accentOutline.metrics) {
    return { status: "unknown" };
  }
  const baseMetrics = baseOutline.metrics;
  if (
    metrics.sbx !== baseMetrics.sbx ||
    metrics.sby !== baseMetrics.sby ||
    metrics.wx !== baseMetrics.wx ||
    metrics.wy !== baseMetrics.wy ||
    accentOutline.metrics.sbx !== asb
  ) {
    return { status: "fail" };
  }
  if (
    !fontBBox ||
    paintType !== 0 ||
    metrics.sby !== 0 ||
    accentOutline.metrics.sby !== 0
  ) {
    return { status: "unknown" };
  }

  // The accent program's coordinates include its own sidebearing. Place
  // that outline at the prescribed displacement from the base bearing.
  const dx = metrics.sbx + adx - asb;
  const endpointBBox = combineBounds(
    baseOutline.endpointBBox,
    accentOutline.endpointBBox,
    dx,
    ady
  );
  const controlBBox = combineBounds(
    baseOutline.controlBBox,
    accentOutline.controlBBox,
    dx,
    ady
  );
  if (
    !contains(fontBBox, endpointBBox) ||
    !contains(CHARACTER_SPACE, endpointBBox)
  ) {
    return { status: "fail" };
  }
  // A cubic's control hull can extend beyond its actual extrema. Exceeding
  // the box with the hull alone is inconclusive rather than a violation.
  if (
    !contains(fontBBox, controlBBox) ||
    !contains(CHARACTER_SPACE, controlBBox)
  ) {
    return { status: "unknown" };
  }
  return { status: "pass", endpointBBox, controlBBox };
}

export { inspectPdfAType1Seac };
