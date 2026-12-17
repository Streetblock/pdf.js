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
  getType1NumberBounds,
  includeType1CubicBounds,
  includeType1LineBounds,
  recordType1Quotient,
  recordType1Sum,
  subtractType1Intervals,
  translateType1Bounds,
} from "../index.js";
import assert from "node:assert/strict";
import { test } from "node:test";

const emptyBounds = () => ({ innerBBox: null, outerBBox: null });
const arch = [
  { x: 0, y: 0 },
  { x: 1, y: 4 },
  { x: 2, y: 4 },
  { x: 3, y: 0 },
];

test("line segments accumulate exact bounds in both directions", () => {
  const bounds = emptyBounds();
  const numbers = new Map();
  const join = { x: -3, y: 4 };
  includeType1LineBounds(bounds, numbers, { x: 1, y: -2 }, join);
  includeType1LineBounds(bounds, numbers, join, { x: 5, y: 0 });
  assert.deepEqual(bounds.innerBBox, [-3, -2, 5, 4]);
  assert.deepEqual(bounds.outerBBox, bounds.innerBBox);
  assert.equal(checkType1OutlineBounds([-3, -2, 5, 4], bounds), "pass");
  assert.equal(checkType1OutlineBounds([-2, -2, 5, 4], bounds), "fail");
});

test("a zero-length line gives no witness of an escaping outline", () => {
  const bounds = emptyBounds();
  const point = { x: 1, y: 2 };
  includeType1LineBounds(bounds, new Map(), point, point);
  assert.deepEqual(bounds.outerBBox, [1, 2, 1, 2]);
  assert.equal(bounds.innerBBox, null);
  assert.equal(checkType1OutlineBounds([0, 0, 1, 1], bounds), "unknown");
});

test("one subdivision proves the arch reaches 3 despite controls at 4", () => {
  const bounds = emptyBounds();
  const budget = { remaining: 1 };
  includeType1CubicBounds(bounds, new Map(), arch, true, budget);
  assert.equal(budget.remaining, 0);
  assert.deepEqual(bounds.outerBBox, [0, 0, 3, 3]);
  assert.deepEqual(bounds.innerBBox, bounds.outerBBox);
  assert.equal(checkType1OutlineBounds([0, 0, 3, 3], bounds), "pass");
  assert.equal(checkType1OutlineBounds([0, 0, 3, 2], bounds), "fail");
});

test("exhausted subdivision budget keeps the full control hull", () => {
  const bounds = emptyBounds();
  const budget = { remaining: 0 };
  includeType1CubicBounds(bounds, new Map(), arch, true, budget);
  assert.equal(budget.remaining, 0);
  assert.deepEqual(bounds.outerBBox, [0, 0, 3, 4]);
  assert.deepEqual(bounds.innerBBox, [0, 0, 3, 0]);
  assert.equal(checkType1OutlineBounds([0, 0, 3, 3], bounds), "unknown");
});

test("a flex curve that may become a line contributes no interior witness", () => {
  const bounds = emptyBounds();
  const numbers = new Map();
  includeType1LineBounds(bounds, numbers, arch[0], arch[3]);
  includeType1CubicBounds(bounds, numbers, arch, false);
  assert.deepEqual(bounds.outerBBox, [0, 0, 3, 3]);
  assert.deepEqual(bounds.innerBBox, [0, 0, 3, 0]);
  assert.equal(checkType1OutlineBounds([0, 0, 3, 2], bounds), "unknown");
});

test("a peak at a non-dyadic parameter stays between witness and enclosure", () => {
  // y(t) = 81t(1-t)^2 reaches 12 at t = 1/3.
  const controls = [0, 27, 0, 0].map((y, x) => ({ x, y }));
  const bounds = emptyBounds();
  includeType1CubicBounds(bounds, new Map(), controls);
  assert.ok(bounds.innerBBox[3] <= 12 && bounds.outerBBox[3] >= 12);
  assert.equal(checkType1OutlineBounds([0, 0, 3, 12.001], bounds), "pass");
  assert.equal(checkType1OutlineBounds([0, 0, 3, 11.999], bounds), "fail");
});

test("interval endpoints round outward at binary64 halfway values", () => {
  const unit = Number.EPSILON;
  const half = [unit / 2, unit / 2];
  assert.deepEqual(addType1Intervals([1, 1], half), [1, 1 + unit]);
  assert.deepEqual(subtractType1Intervals([-1, -1], half), [-1 - unit, -1]);
  assert.deepEqual(subtractType1Intervals([2, 5], [-2, 1]), [1, 7]);
});

test("uncertainty in a quotient propagates to a translated line endpoint", () => {
  const numbers = new Map();
  recordType1Quotient(numbers, 0.25, 1, 4);
  assert.deepEqual(getType1NumberBounds(numbers, 0.25), [0.25, 0.25]);
  const third = 1 / 3;
  recordType1Quotient(numbers, third, 1, 3);
  const x = 1 + third;
  recordType1Sum(numbers, x, 1, third);
  const bounds = emptyBounds();
  includeType1LineBounds(bounds, numbers, { x: 0, y: 0 }, { x, y: 1 });
  assert.ok(bounds.innerBBox[2] <= x && bounds.outerBBox[2] > x);
  assert.equal(checkType1OutlineBounds([0, 0, x, 1], bounds), "unknown");
});

test("accent translation uses opposite offset limits for inner and outer bounds", () => {
  const box = Object.freeze([1, 2, 7, 9]);
  const dx = [-3, -1];
  assert.deepEqual(translateType1Bounds(box, dx, 1), [-2, 3, 6, 10]);
  assert.deepEqual(translateType1Bounds(box, dx, 1, true), [0, 3, 4, 10]);
  assert.equal(translateType1Bounds(null, dx, 1), null);
});
