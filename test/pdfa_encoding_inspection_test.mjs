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

import assert from "node:assert/strict";
import { checkPdfACMapWMode } from "../src/core/pdfa_encoding_inspection.js";
import { test } from "node:test";

test("PDF writing mode range and PDF/A agreement are independent", () => {
  for (const [stream, dictionary, domain, agreement] of [
    [0, undefined, "pass", "pass"],
    [1, 1, "pass", "pass"],
    [1, 0, "pass", "fail"],
    [2, 2, "fail", "pass"],
    [-1, 0, "fail", "fail"],
    [0, "0", "fail", "fail"],
    [null, 0, "unknown", "unknown"],
    [undefined, 2, "fail", "unknown"],
    [0, Symbol("unreadable"), "unknown", "unknown"],
    [2, Symbol("unreadable"), "fail", "unknown"],
    [2 ** 54, 2 ** 54, "fail", "unknown"],
  ]) {
    assert.deepEqual(checkPdfACMapWMode({ writingMode: stream }, dictionary), {
      domain,
      agreement,
    });
  }
});
