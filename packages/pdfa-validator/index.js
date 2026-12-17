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

// Keep this entry point usable in a browser worker and Node without PDF.js.
export { inspectCalculator } from "./calculator.js";
export { inspectJpxCodestream } from "./jpx_codestream.js";
export { inspectJpxAlpha } from "./jpx.js";
export {
  checkType1CounterControl,
  MAX_TYPE1_COUNTER_ARGS,
} from "./type1_counter.js";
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
} from "./type1_geometry.js";
export {
  MAX_OTHER_SUBR_TOKENS,
  OTHER_SUBR_STACK_WORDS,
  type1OtherSubrStackReturns,
} from "./type1_othersubr.js";
