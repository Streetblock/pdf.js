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
  addType1Intervals,
  checkType1OutlineBounds,
  subtractType1Intervals,
  translateType1Bounds,
} from "../../packages/pdfa-validator/index.js";
import { StandardEncoding } from "./encodings.js";

const CHARACTER_SPACE = [-2000, -2000, 2000, 2000];

function combineBounds(base, accent) {
  if (!accent) {
    return base;
  }
  if (!base) {
    return accent;
  }
  return [
    Math.min(base[0], accent[0]),
    Math.min(base[1], accent[1]),
    Math.max(base[2], accent[2]),
    Math.max(base[3], accent[3]),
  ];
}

// Adobe Type 1 Font Format, section 6.4. Components are resolved through the
// original Type 1 encoding, independently of any PDF Encoding overrides.
function inspectPdfAType1Seac(
  { base, accent, metricBounds, offsetBounds },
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
  if (!baseOutline.metricBounds || !accentOutline.metricBounds) {
    return { status: "unknown" };
  }
  const accentMetrics = accentOutline.metricBounds;
  const { asb, adx, ady } = offsetBounds;
  const metricPairs = Object.entries(metricBounds).map(([name, interval]) => [
    interval,
    baseOutline.metricBounds[name],
  ]);
  metricPairs.push([asb, accentMetrics.sbx]);
  let exactMetrics = true;
  for (const [[low, high], [otherLow, otherHigh]] of metricPairs) {
    if (high < otherLow || low > otherHigh) {
      return { status: "fail" };
    }
    exactMetrics &&= low === high && low === otherLow && low === otherHigh;
  }
  if (fontBBox?.every(value => value === 0)) {
    return { status: "fail" };
  }

  if (
    !fontBBox ||
    paintType !== 0 ||
    !exactMetrics ||
    metricBounds.sby.some(value => value !== 0) ||
    accentMetrics.sby.some(value => value !== 0)
  ) {
    return { status: "unknown" };
  }

  // The accent program's coordinates include its own sidebearing. Place
  // that outline at the prescribed displacement from the base bearing.
  const dx = subtractType1Intervals(
    addType1Intervals(metricBounds.sbx, adx),
    asb
  );
  const innerBBox = combineBounds(
    baseOutline.innerBBox,
    translateType1Bounds(accentOutline.innerBBox, dx, ady, true)
  );
  const outerBBox = combineBounds(
    baseOutline.outerBBox,
    translateType1Bounds(accentOutline.outerBBox, dx, ady)
  );
  const outline = { innerBBox, outerBBox };
  const fontStatus = checkType1OutlineBounds(fontBBox, outline);
  const spaceStatus = checkType1OutlineBounds(CHARACTER_SPACE, outline);
  if (fontStatus === "fail" || spaceStatus === "fail") {
    return { status: "fail" };
  }
  return {
    status:
      fontStatus === "pass" && spaceStatus === "pass" ? "pass" : "unknown",
    ...outline,
  };
}

export { inspectPdfAType1Seac };
