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

const MAX_TYPE1_COUNTER_ARGS = 4096;
const MAX_OPERAND = 32000;

// Adobe Type 1 Font Format Supplement, sections 2.2–2.6. The caller supplies
// PostScript pop order: the most recent call's arguments first and each call's
// charstring arguments in their original order.
function checkType1CounterControl(args) {
  if (args.length > MAX_TYPE1_COUNTER_ARGS) {
    return "unknown";
  }
  if (
    args.some(value => !Number.isFinite(value) || Math.abs(value) > MAX_OPERAND)
  ) {
    return "fail";
  }
  let at = 0;
  // The horizontal and vertical sets each start with a group count. A
  // negative final width delimits each group and is measured from its far edge.
  for (let direction = 0; direction < 2; direction++) {
    const groups = args[at++];
    if (
      !Number.isInteger(groups) ||
      groups < 0 ||
      groups * 2 > args.length - at
    ) {
      return "fail";
    }
    for (let group = 0; group < groups; group++) {
      let far = 0;
      let first = true;
      while (true) {
        if (at + 2 > args.length) {
          return "fail";
        }
        const edge = far + args[at++];
        const width = args[at++];
        const near = edge + Math.min(width, 0);
        if (!first && near < far) {
          return "fail";
        }
        if (width < 0) {
          break;
        }
        far = edge + width;
        first = false;
      }
    }
  }
  return at === args.length ? "pass" : "fail";
}

export { checkType1CounterControl, MAX_TYPE1_COUNTER_ARGS };
