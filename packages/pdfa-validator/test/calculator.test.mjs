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
import { inspectCalculator } from "../index.js";
import { test } from "node:test";

const encode = source => new TextEncoder().encode(source);
const unit = Object.freeze([0, 1]);

function check(source, status, detail, domain = unit) {
  const finding = inspectCalculator(encode(source), domain);
  assert.equal(finding.status, status, finding.detail);
  assert.match(finding.detail, detail);
}

test("the public API inspects only the supplied byte view and preserves its inputs", () => {
  const bytes = encode("x{ dup mul }y");
  const original = bytes.slice();
  const view = bytes.subarray(1, -1);
  assert.deepEqual(inspectCalculator(view, unit), {
    status: "pass",
    detail:
      "Calculator syntax and one finite numeric output were proven within the inspected domain.",
  });
  assert.deepEqual(bytes, original);
  assert.deepEqual(unit, [0, 1]);
});

test("a missing or unbounded scalar input cannot establish a result", () => {
  const bytes = encode("{ abs }");
  for (const domain of [
    undefined,
    null,
    [],
    [1],
    [1, 0],
    [0, 1, 2],
    [NaN, 1],
    [0, Infinity],
    ["0", 1],
  ]) {
    assert.deepEqual(inspectCalculator(bytes, domain), {
      status: "unknown",
      detail: "The calculator input domain could not be established.",
    });
  }
  check("{ abs }", "pass", /numeric output/, [1, 1]);
});

test("syntax is checked even when the input domain is missing", () => {
  assert.deepEqual(inspectCalculator(encode("{ system }"), null), {
    status: "fail",
    detail: "The calculator body contains a forbidden token or operator.",
  });
});

for (const [source, detail] of [
  ["dup mul", /enclosed in braces/],
  ["{ dup mul", /unmatched braces/],
  ["{} {}", /closing brace/],
  ["{ 1e3 mul }", /forbidden token/],
  ["{ false { unknown } if }", /forbidden token/],
  ["{ { pop } }", /requires if/],
  ["{ true { } { } if }", /require ifelse/],
  ["{ ifelse }", /brace-delimited/],
  ["{ 0 {} if }", /requires a Boolean/],
  ["{ add }", /underflows/],
  ["{ 1 index }", /index exceeds/],
  ["{ 2 copy }", /count is out of range/],
  ["{ 1.0 not }", /invalid operand type/],
  ["{ pop true }", /one numeric output/],
  ["{ dup }", /one numeric output/],
  ["{ pop }", /one numeric output/],
  ["{ pop 0 0 atan }", /undefined/],
  ["{ pop -1 .5 exp }", /invalid domain/],
  ["{ dup sub 1 exch div }", /divides by zero/],
]) {
  test("definite failure: " + source, () => check(source, "fail", detail));
}

for (const source of [
  "{ % Ignore braces }{ and operators\r\n .5\x00add +1. mul }",
  "{ 1 copy pop 0 index mul 1 2 3 -1 roll pop pop }",
  "{ cvi 3 and 1 bitshift 2 idiv 3 mod not }",
  "{ abs 2 exp sqrt 1 add ln }",
  "{ true false xor { 1 exch sub } { pop pop } ifelse }",
  "{ false { add } if }",
  "{ dup .5 lt { dup mul } { 1 exch sub } ifelse }",
]) {
  test("one numeric output: " + JSON.stringify(source), () => {
    check(source, "pass", /numeric output/);
  });
}

test("a domain can make the same mathematical operation safe, invalid or undecidable", () => {
  check("{ sqrt }", "pass", /numeric output/, [0, 1]);
  check("{ sqrt }", "fail", /invalid domain/, [-2, -1]);
  check("{ sqrt }", "unknown", /depends on its input/, [-1, 1]);
  check("{ 1 exch div }", "pass", /numeric output/, [1, 2]);
  check("{ 1 exch div }", "fail", /divides by zero/, [0, 0]);
  check("{ 1 exch div }", "unknown", /possible zero divisor/, [0, 1]);
});

test("a failure in a conditional branch depends on its reachability", () => {
  const source = "{ dup 0 lt { add } if }";
  check(source, "pass", /numeric output/, [0, 1]);
  check(source, "fail", /underflows/, [-2, -1]);
  check(source, "unknown", /underflows/, [-1, 1]);
});

for (const [source, detail] of [
  ["{ pop 9007199254740993 }", /integer literal/],
  ["{ pop -2147483648 -1 idiv }", /integer quotient/],
  ["{ cvi 2147483647 add not }", /integer type/],
  ["{ dup cvi index }", /stack count depends/],
  ["{ 2 exch exp }", /variable exponent/],
  ["{ pop 10 1000 exp }", /bounded finitely/],
]) {
  test("incomplete proof: " + source, () => check(source, "unknown", detail));
}

// Exercise the last admissible input and the first input beyond each limit.
// A fresh call after exhaustion must start with an independent budget.
const branch = "dup .5 lt {} if ";
for (const [limit, source, detail] of [
  [65536, n => "{}".padEnd(n), /byte inspection limit/],
  [4096, n => "{ " + "abs ".repeat(n - 2) + "}", /token inspection limit/],
  [
    24,
    n => "{ " + "true { ".repeat(n) + "} if ".repeat(n) + "}",
    /brace nesting limit/,
  ],
  [
    128,
    n => "{ " + "dup ".repeat(n - 1) + "pop ".repeat(n - 1) + "}",
    /operand stack limit/,
  ],
  // Six ambiguous conditionals produce 64 possible states.
  [6, n => "{ " + branch.repeat(n) + "}", /branch inspection limit/],
  // Four uncertain branches cost 4 * (1 + 2 + 4 + 8) operations. Each
  // following unary operator costs 16 operations, one per feasible state.
  [
    4,
    n => "{ " + "abs ".repeat(n) + branch.repeat(4) + "abs ".repeat(508) + "}",
    /operation inspection limit/,
  ],
]) {
  test("inspection budget: " + detail.source, () => {
    check(source(limit + 1), "unknown", detail);
    check(source(limit), "pass", /numeric output/);
  });
}
