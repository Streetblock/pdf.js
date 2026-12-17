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
  MAX_OTHER_SUBR_TOKENS,
  OTHER_SUBR_STACK_WORDS,
  type1OtherSubrStackReturns,
} from "../index.js";
import assert from "node:assert/strict";
import { test } from "node:test";

function prove(source) {
  return type1OtherSubrStackReturns(Object.freeze(source.split(" ")));
}

test("the public operator list is immutable", () => {
  const words = [...OTHER_SUBR_STACK_WORDS];
  assert.ok(Object.isFrozen(OTHER_SUBR_STACK_WORDS));
  for (const word of ["for", "ifelse", "repeat", "dup"]) {
    const index = words.indexOf(word);
    assert.ok(index >= 0);
    assert.throws(() => {
      OTHER_SUBR_STACK_WORDS[index] = "exec";
    }, TypeError);
  }
  assert.deepEqual([...OTHER_SUBR_STACK_WORDS], words);
  assert.equal(prove("dup pop")[1], 1);
  assert.equal(prove("exec"), null);
});

// For a body that consumes exactly n arguments, only that arity can
// discard all arguments and still return the required original slots.
function checkDiscard(source, n) {
  const expected = new Int8Array(23).fill(-1);
  expected[n] = 0;
  assert.deepEqual(prove(source), expected, source);
}

test("the return table tracks original argument order and each arity", () => {
  const tokens = Object.freeze(["exch", "pop"]);
  const table = type1OtherSubrStackReturns(tokens);
  const expected = new Int8Array(23).fill(-1);
  expected[2] = 1;
  assert.deepEqual(table, expected);
  table[2] = -1;
  assert.deepEqual(type1OtherSubrStackReturns(tokens), expected);
  assert.deepEqual(tokens, ["exch", "pop"]);
  assert.equal(prove("exch"), null);
});

test("uncertain branches must agree on every remaining argument", () => {
  const table = prove("dup 0 lt { dup pop } { 0 add } ifelse");
  assert.equal(table[0], -1);
  for (let count = 1; count <= 22; count++) {
    assert.equal(table[count], count);
  }
  assert.equal(prove("dup 0 lt { exch } { } ifelse"), null);
  checkDiscard("true { pop } { pop pop } ifelse", 1);
});

test("repeat charges empty bodies and honors fixed iteration counts", () => {
  checkDiscard("2 { pop } repeat", 2);
  assert.equal(prove("94 { } repeat")[22], 22);
  assert.equal(prove("95 { } repeat"), null);
  assert.equal(prove("{ pop } repeat"), null);
  assert.equal(prove("2.0 { pop } repeat"), null);
});

test("for includes the last counter in both directions", () => {
  checkDiscard("1 1 3 { pop pop } for", 3);
  checkDiscard("2 -1 -1 { pop pop } for", 4);
  assert.equal(prove("1 -1 2 { pop pop } for")[0], 0);
});

test("exact binary fractions preserve the proved number of iterations", () => {
  checkDiscard("0 .5 1 { pop pop } for", 3);
  checkDiscard("1.0 -.25 0 { pop pop } for", 5);
  checkDiscard("0.5 0.5 mul .25 .75 { pop pop } for", 3);
});

test("inexact and type-sensitive real counters stay unproven", () => {
  // The long decimal rounds to 0.5 when parsed directly as a JS number.
  for (const step of ["0.1", "0.500000000000000000000000000001"]) {
    assert.equal(prove(`0 ${step} 1 { pop } for`), null);
  }
  assert.equal(prove("0 .5 0 { index pop } for"), null);
  assert.equal(prove("0 1 1.0 { pop } for"), null);
});

test("unsupported operators, malformed procedures and unbounded loops stay open", () => {
  for (const source of [
    "exec",
    "1 { pop repeat",
    "true { dup } ifelse",
    "0 0 1 { pop } for",
    "0 1 99 { pop } for",
    "2 { 99 { } repeat } repeat",
  ]) {
    assert.equal(prove(source), null, source);
  }
});

test("token limits apply before the stack proof", () => {
  assert.equal(MAX_OTHER_SUBR_TOKENS, 48);
  const tokens = Array(24).fill(["0", "pop"]).flat();
  assert.equal(type1OtherSubrStackReturns(tokens)[22], 22);
  assert.equal(type1OtherSubrStackReturns([...tokens, "pop"]), null);
  assert.equal(type1OtherSubrStackReturns([]), null);
});
