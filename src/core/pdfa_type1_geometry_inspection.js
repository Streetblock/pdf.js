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

const FLOAT = new DataView(new ArrayBuffer(8));
const MAX_INTERVALS = 128;
const MAX_DEPTH = 30;
const TARGET_GAP = 1e-8;

function adjacent(value, direction) {
  if (value === 0) {
    return direction * Number.MIN_VALUE;
  }
  if (!Number.isFinite(value)) {
    return value * direction > 0 ? value : -direction * Number.MAX_VALUE;
  }
  FLOAT.setFloat64(0, value);
  const hi = FLOAT.getUint32(0);
  const lo = FLOAT.getUint32(4);
  if (value > 0 === direction > 0) {
    FLOAT.setUint32(4, lo + 1);
    if (lo === 0xffffffff) {
      FLOAT.setUint32(0, hi + 1);
    }
  } else {
    FLOAT.setUint32(4, lo - 1);
    if (lo === 0) {
      FLOAT.setUint32(0, hi - 1);
    }
  }
  return FLOAT.getFloat64(0);
}

function roundedAdd(first, second, direction) {
  const sum = first + second;
  if (!Number.isFinite(sum)) {
    if (Number.isNaN(sum)) {
      return direction * Infinity;
    }
    return Number.isFinite(first) && Number.isFinite(second)
      ? adjacent(sum, direction)
      : sum;
  }
  // TwoSum recovers the rounding error, preserving representable sums.
  const roundedSecond = sum - first;
  const error = first - (sum - roundedSecond) + (second - roundedSecond);
  return direction * error > 0 ? adjacent(sum, direction) : sum;
}

function roundedHalf(value, direction) {
  const half = value * 0.5;
  // Halving can round only at the subnormal boundary.
  return direction * (value - 2 * half) > 0 ? adjacent(half, direction) : half;
}

function average(first, second) {
  return [
    roundedHalf(roundedAdd(first[0], second[0], -1), -1),
    roundedHalf(roundedAdd(first[1], second[1], 1), 1),
  ];
}

function getType1NumberBounds(numbers, value) {
  return numbers.get(value) ?? [value, value];
}

function addType1Intervals(first, second) {
  return [
    roundedAdd(first[0], second[0], -1),
    roundedAdd(first[1], second[1], 1),
  ];
}

function subtractType1Intervals(first, second) {
  return addType1Intervals(first, [-second[1], -second[0]]);
}

// Every entry encloses all exact values observed for the same binary64 key.
// Widen on a collision rather than deducing equality from rounded values.
function record(numbers, value, low, high) {
  if (low !== value || high !== value) {
    const [priorLow, priorHigh] = getType1NumberBounds(numbers, value);
    numbers.set(value, [Math.min(low, priorLow), Math.max(high, priorHigh)]);
  }
}

function recordType1Sum(numbers, sum, first, second) {
  if (
    !numbers.has(first) &&
    !numbers.has(second) &&
    Number.isSafeInteger(first) &&
    Number.isSafeInteger(second) &&
    Number.isSafeInteger(sum)
  ) {
    return;
  }
  const a = getType1NumberBounds(numbers, first);
  const b = getType1NumberBounds(numbers, second);
  record(numbers, sum, ...addType1Intervals(a, b));
}

function exactQuotient(first, second, value) {
  if (first === 0) {
    return true;
  }
  if (
    Number.isSafeInteger(first) &&
    Number.isSafeInteger(second) &&
    first % second === 0
  ) {
    return true;
  }
  const power = Math.floor(Math.log2(Math.abs(second)));
  return Math.abs(second) === 2 ** power && value * second === first;
}

function recordType1Quotient(numbers, value, first, second) {
  const a = getType1NumberBounds(numbers, first);
  const b = getType1NumberBounds(numbers, second);
  if (b[0] <= 0 && b[1] >= 0) {
    record(numbers, value, -Infinity, Infinity);
    return;
  }
  let low = Infinity;
  let high = -Infinity;
  for (const numerator of a) {
    for (const divisor of b) {
      const quotient = numerator / divisor;
      if (Number.isNaN(quotient)) {
        record(numbers, value, -Infinity, Infinity);
        return;
      }
      const exact = exactQuotient(numerator, divisor, quotient);
      low = Math.min(low, exact ? quotient : adjacent(quotient, -1));
      high = Math.max(high, exact ? quotient : adjacent(quotient, 1));
    }
  }
  record(numbers, value, low, high);
}

function splitCubic([first, second, third, fourth]) {
  const left = average(first, second);
  const middle = average(second, third);
  const right = average(third, fourth);
  const leftJoin = average(left, middle);
  const rightJoin = average(middle, right);
  const midpoint = average(leftJoin, rightJoin);
  return [
    [first, left, leftJoin, midpoint],
    [midpoint, rightJoin, right, fourth],
  ];
}

function monotonicEndpoints(controls) {
  // The derivative's Bernstein controls have the sign of consecutive
  // control differences. Interval comparisons certify monotonicity.
  let rising = true;
  let falling = true;
  for (let i = 1; i < controls.length; i++) {
    rising &&= controls[i - 1][1] <= controls[i][0];
    falling &&= controls[i - 1][0] >= controls[i][1];
  }
  if (rising) {
    return [controls[0][0], controls[3][1]];
  }
  if (falling) {
    return [controls[3][0], controls[0][1]];
  }
  return null;
}

function cubicBounds(controls, budget) {
  let minWitness = Math.min(controls[0][1], controls[3][1]);
  let maxWitness = Math.max(controls[0][0], controls[3][0]);
  let minOuter = Infinity;
  let maxOuter = -Infinity;
  const pending = [{ controls, depth: 0 }];
  let processed = 0;
  while (pending.length) {
    const current = pending.pop();
    const { controls: segment, depth } = current;
    const monotonic = monotonicEndpoints(segment);
    const range = monotonic ?? [
      Math.min(...segment.map(item => item[0])),
      Math.max(...segment.map(item => item[1])),
    ];
    if (
      !monotonic &&
      Number.isFinite(range[0]) &&
      Number.isFinite(range[1]) &&
      depth < MAX_DEPTH &&
      processed++ < MAX_INTERVALS &&
      (!budget || budget.remaining > 0) &&
      (range[0] < minWitness - TARGET_GAP || range[1] > maxWitness + TARGET_GAP)
    ) {
      if (budget) {
        budget.remaining--;
      }
      const [left, right] = splitCubic(segment);
      minWitness = Math.min(minWitness, right[0][1]);
      maxWitness = Math.max(maxWitness, right[0][0]);
      pending.push(
        { controls: right, depth: depth + 1 },
        { controls: left, depth: depth + 1 }
      );
    } else {
      // If the budget or precision limit is reached, retain the interval
      // hull of the unsplit segment instead of guessing at derivative roots.
      minOuter = Math.min(minOuter, range[0]);
      maxOuter = Math.max(maxOuter, range[1]);
    }
  }
  return { minOuter, maxOuter, minWitness, maxWitness };
}

function mergeBox(first, second) {
  return first
    ? [
        Math.min(first[0], second[0]),
        Math.min(first[1], second[1]),
        Math.max(first[2], second[2]),
        Math.max(first[3], second[3]),
      ]
    : second;
}

function includeType1OutlinePoint(bounds, numbers, point, includeInner) {
  const [x0, x1] = getType1NumberBounds(numbers, point.x);
  const [y0, y1] = getType1NumberBounds(numbers, point.y);
  bounds.outerBBox = mergeBox(bounds.outerBBox, [x0, y0, x1, y1]);
  if (includeInner) {
    bounds.innerBBox = mergeBox(bounds.innerBBox, [x1, y1, x0, y0]);
  }
}

function includeType1LineBounds(bounds, numbers, start, end) {
  const nontrivial = start.x !== end.x || start.y !== end.y;
  includeType1OutlinePoint(bounds, numbers, start, nontrivial);
  includeType1OutlinePoint(bounds, numbers, end, nontrivial);
}

function includeType1CubicBounds(
  bounds,
  numbers,
  controls,
  includeInner = true,
  budget
) {
  const x = cubicBounds(
    controls.map(point => getType1NumberBounds(numbers, point.x)),
    budget
  );
  const y = cubicBounds(
    controls.map(point => getType1NumberBounds(numbers, point.y)),
    budget
  );
  bounds.outerBBox = mergeBox(bounds.outerBBox, [
    x.minOuter,
    y.minOuter,
    x.maxOuter,
    y.maxOuter,
  ]);
  if (
    includeInner &&
    (x.minOuter !== x.maxOuter || y.minOuter !== y.maxOuter)
  ) {
    bounds.innerBBox = mergeBox(bounds.innerBBox, [
      x.minWitness,
      y.minWitness,
      x.maxWitness,
      y.maxWitness,
    ]);
  }
}

function translateType1Bounds(box, dx, dy, inner = false) {
  if (box === null) {
    return null;
  }
  const x = Array.isArray(dx) ? dx : [dx, dx];
  const y = Array.isArray(dy) ? dy : [dy, dy];
  const low = inner ? 1 : 0;
  const direction = inner ? 1 : -1;
  return [
    roundedAdd(box[0], x[low], direction),
    roundedAdd(box[1], y[low], direction),
    roundedAdd(box[2], x[1 - low], -direction),
    roundedAdd(box[3], y[1 - low], -direction),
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

function checkType1OutlineBounds(bounds, { innerBBox, outerBBox }) {
  // The enclosure proves containment. The inner limits come from actual
  // curve points and can prove that at least one of them lies outside.
  if (!contains(bounds, innerBBox)) {
    return "fail";
  }
  return contains(bounds, outerBBox) ? "pass" : "unknown";
}

export {
  addType1Intervals,
  checkType1OutlineBounds,
  getType1NumberBounds,
  includeType1CubicBounds,
  includeType1LineBounds,
  recordType1Quotient,
  recordType1Sum,
  subtractType1Intervals,
  translateType1Bounds,
};
