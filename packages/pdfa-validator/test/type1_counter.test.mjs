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

import { checkType1CounterControl, MAX_TYPE1_COUNTER_ARGS } from "../index.js";
import assert from "node:assert/strict";
import { test } from "node:test";

test("counter groups reset their coordinates in both directions", () => {
  const horizontal = [2, 10, 5, 2, -2, -12, -3];
  const vertical = [1, -3, 5, 4, -2];
  const args = Object.freeze([...horizontal, ...vertical]);
  assert.equal(checkType1CounterControl(args), "pass");
  assert.deepEqual(args, [...horizontal, ...vertical]);
  assert.equal(checkType1CounterControl([0, 0]), "pass");
});

test("a negative closing width is measured from the far edge", () => {
  // The first stem ends at 15. A width of -2 at 17 touches that stem.
  assert.equal(checkType1CounterControl([1, 10, 5, 2, -2, 0]), "pass");
  assert.equal(checkType1CounterControl([1, 10, 5, 1, -2, 0]), "fail");
});

test("both sets must contain exactly the declared complete groups", () => {
  for (const args of [
    [],
    [0],
    [0, 0, 0],
    [-1, 0],
    [0, 0.5, 2, -1],
    [2, 1, -1, 0],
    [1, 2, 3, 0],
    [0, 1, 2],
  ]) {
    assert.equal(checkType1CounterControl(args), "fail", String(args));
  }
});

test("counter operands must be finite and within the supported range", () => {
  for (const edge of [-32000, 32000]) {
    assert.equal(checkType1CounterControl([0, 1, edge, -1]), "pass");
  }
  for (const edge of [-32001, 32001, Infinity, NaN]) {
    assert.equal(checkType1CounterControl([0, 1, edge, -1]), "fail");
  }
});

test("exhausted counter budgets leave the result open", () => {
  assert.equal(MAX_TYPE1_COUNTER_ARGS, 4096);
  const groups = (MAX_TYPE1_COUNTER_ARGS - 2) / 2;
  const args = [groups, ...Array(groups).fill([1, -1]).flat(), 0];
  assert.equal(checkType1CounterControl(args), "pass");
  assert.equal(checkType1CounterControl([...args, 0]), "unknown");
});
