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

import { inspectJpxAlpha, inspectJpxCodestream } from "../index.js";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { grayAlphaBase64 } from "./jp2-fixture.mjs";
import { test } from "node:test";

const image = Buffer.from(grayAlphaBase64, "base64");
const sot = image.indexOf(Buffer.of(0xff, 0x90));
const counts = {
  headerSegments: 5,
  tileParts: 1,
  tiles: 1,
  openEndedTileParts: 0,
};

test("both checks respect the supplied byte view and preserve the input", () => {
  const bytes = new Uint8Array(image.length + 12).fill(0xff);
  bytes.set(image, 5);
  const original = bytes.slice();
  const view = bytes.subarray(5, 5 + image.length);
  const alpha = inspectJpxAlpha(view, 1);
  assert.equal(alpha.status, "pass", alpha.detail);
  assert.equal(alpha.transparent, true);
  const stream = inspectJpxCodestream(view);
  assert.equal(stream.status, "pass", stream.detail);
  assert.deepEqual(stream.counts, counts);
  assert.deepEqual(bytes, original);
});

for (const [mode, status, transparent] of [
  [0, "pass", false],
  [2, "unknown", null],
  [3, "unknown", null],
]) {
  test(`straight opacity with embedded alpha mode ${mode}`, () => {
    const result = inspectJpxAlpha(image, mode);
    assert.equal(result.status, status, result.detail);
    assert.equal(result.transparent, transparent);
  });
}

test("the second channel definition determines the opacity type", () => {
  const bytes = Buffer.from(image);
  const type = bytes.indexOf("cdef") + 4 + 2 + 6 + 2;
  bytes.writeUInt16BE(2, type);
  assert.equal(inspectJpxAlpha(bytes, 2).transparent, true);
  bytes.writeUInt16BE(3, type);
  const invalid = inspectJpxAlpha(bytes, 1);
  assert.equal(invalid.status, "fail");
  assert.equal(invalid.transparent, null);
  assert.match(invalid.detail, /channel type/);
  assert.equal(inspectJpxCodestream(bytes).status, "pass");
});

function checkWrapper(bytes, status, reason) {
  const alpha = inspectJpxAlpha(bytes, 1);
  assert.equal(alpha.status, status, alpha.detail);
  assert.equal(alpha.transparent, null);
  assert.match(alpha.detail, reason);
  assert.deepEqual(inspectJpxCodestream(bytes), {
    status,
    detail: alpha.detail,
  });
}

test("a raw codestream is outside JP2 inspection", () => {
  checkWrapper(image.subarray(image.indexOf("jp2c") + 4), "unknown", /raw/);
});

test("a truncated container cannot expose a partial codestream", () => {
  checkWrapper(image.subarray(0, -1), "fail", /box length/);
});

test("both checks reject a mismatch between ihdr and SIZ", () => {
  const bytes = Buffer.from(image);
  bytes.writeUInt32BE(2, bytes.indexOf("ihdr") + 8);
  checkWrapper(bytes, "fail", /dimensions or components disagree/);
});

test("the 4 MiB limit applies to the view, including all JP2 boxes", () => {
  const limit = 4 * 1024 * 1024;
  const bytes = Buffer.alloc(limit + 1);
  bytes.set(image);
  // A free box with a zero length extends to the end of the supplied view.
  bytes.write("free", image.length + 4);
  const view = bytes.subarray(0, limit);
  assert.equal(inspectJpxAlpha(view, 1).status, "pass");
  assert.equal(inspectJpxCodestream(view).status, "pass");
  checkWrapper(bytes, "unknown", /input limit/);
});

test("the 1024-box budget includes children and resets per inspection", () => {
  // The original has four top-level boxes and three jp2h children.
  const free = Buffer.from("0000000866726565", "hex");
  const bytes = Buffer.concat([image, ...Array(1024 - 7 + 1).fill(free)]);
  checkWrapper(bytes, "unknown", /box count/);
  const view = bytes.subarray(0, -free.length);
  assert.equal(inspectJpxAlpha(view, 1).status, "pass");
  assert.equal(inspectJpxCodestream(view).status, "pass");
});

test("an invalid tile-part extent leaves alpha inspection independent", () => {
  const bytes = Buffer.from(image);
  bytes.writeUInt32BE(17, sot + 6);
  const stream = inspectJpxCodestream(bytes);
  assert.equal(stream.status, "fail");
  assert.match(stream.detail, /extent exceeds/);
  assert.equal(stream.counts.tileParts, 1);
  assert.equal(inspectJpxAlpha(bytes, 1).status, "pass");
});

for (const [marker, status, reason] of [
  [0xff8f, "pass", /final EOC/],
  [0xff90, "fail", /must be final/],
  [0xffd9, "fail", /EOC occurs before/],
  [0xffff, "unknown", /Consecutive FF/],
]) {
  test(`open-ended final tile-part with ${marker.toString(16)} in packet data`, () => {
    const bytes = Buffer.from(image);
    bytes.writeUInt32BE(0, sot + 6);
    bytes.writeUInt16BE(marker, sot + 14);
    const result = inspectJpxCodestream(bytes);
    assert.equal(result.status, status, result.detail);
    assert.match(result.detail, reason);
    assert.deepEqual(result.counts, {
      ...counts,
      openEndedTileParts: 1,
      tiles: status === "pass" ? 1 : 0,
    });
  });
}
