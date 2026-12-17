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

const MAX_OTHER_SUBR_TOKENS = 48;
const MAX_ARGUMENTS = 22;
const MAX_PROOF_STACK = 48;
const MAX_PROOF_DEPTH = 4;
const MAX_PROOF_WORK = 96;
const MAX_UNKNOWN_BRANCHES = 8;
const MAX_LITERAL_RESULT = 32767;
const REAL_FRACTION_BITS = 30;
const REAL_SCALE = 2 ** REAL_FRACTION_BITS;
const REAL_SCALE_BIGINT = BigInt(REAL_SCALE);
const UNKNOWN_CONDITION = Symbol();
const COMPARISON_WORDS = new Set(["eq", "ge", "gt", "le", "lt", "ne"]);
const STACK_WORDS = new Set([
  "add",
  "copy",
  "dup",
  "exch",
  "false",
  "for",
  "if",
  "ifelse",
  "index",
  "mul",
  "neg",
  "pop",
  "repeat",
  "roll",
  "sub",
  "true",
  ...COMPARISON_WORDS,
]);
// The font reader checks for shadowed operators. Never expose the mutable
// lookup set to callers of the standalone package.
const OTHER_SUBR_STACK_WORDS = Object.freeze([...STACK_WORDS]);

function makeProofReal(value) {
  if (
    Math.abs(value) <= MAX_LITERAL_RESULT &&
    Number.isInteger(value * REAL_SCALE) &&
    Math.fround(value) === value
  ) {
    return { real: value || 0 };
  }
  return undefined;
}

function parseProofReal(token) {
  const parts = /^([+-]?)(\d{0,5})\.(\d{0,30})$/.exec(token);
  if (!parts || !(parts[2] || parts[3])) {
    return undefined;
  }
  const [, sign, whole, fraction] = parts;
  // Cancel the powers of five in the decimal denominator before converting
  // to binary. Checking a rounded JavaScript parse can hide inexact literals.
  const numerator = BigInt(fraction);
  const fives = 5n ** BigInt(fraction.length);
  if (numerator % fives !== 0n) {
    return undefined;
  }
  const value =
    Number(whole) + Number(numerator / fives) / 2 ** fraction.length;
  return makeProofReal(sign === "-" ? -value : value);
}

function parseType1StackToken(token) {
  if (token === "true" || token === "false") {
    return token === "true";
  }
  if (
    STACK_WORDS.has(token) &&
    token !== "for" &&
    token !== "if" &&
    token !== "ifelse" &&
    token !== "repeat"
  ) {
    return token;
  }
  return /^[+-]?\d{1,2}$/.test(token) ? Number(token) : parseProofReal(token);
}

function parseProofBlock(tokens, cursor, depth) {
  const operations = [];
  while (cursor.at < tokens.length) {
    const token = tokens[cursor.at++];
    if (token === "}") {
      return depth ? operations : null;
    }
    if (token !== "{") {
      const operation = parseType1StackToken(token);
      if (operation === undefined) {
        return null;
      }
      operations.push(operation);
      continue;
    }
    if (depth >= MAX_PROOF_DEPTH) {
      return null;
    }
    const body = parseProofBlock(tokens, cursor, depth + 1);
    if (!body) {
      return null;
    }
    // Control operators must have immediately supplied literal bodies.
    // Procedure objects stored on the operand stack are outside this grammar.
    const next = tokens[cursor.at++];
    if (next === "repeat" || next === "for") {
      operations.push({ loop: next, body });
      continue;
    }
    let whenFalse = [];
    if (next === "{") {
      whenFalse = parseProofBlock(tokens, cursor, depth + 1);
      if (!whenFalse || tokens[cursor.at++] !== "ifelse") {
        return null;
      }
    } else if (next !== "if") {
      return null;
    }
    operations.push({ whenTrue: body, whenFalse });
  }
  return depth ? null : operations;
}

function isProofReal(value) {
  return typeof value === "object" && value !== null && "real" in value;
}

function knownNumberValue(value) {
  return isProofReal(value) ? value.real : value;
}

function isProofNumber(value) {
  return (
    typeof value === "number" ||
    isProofReal(value) ||
    (typeof value === "symbol" && value !== UNKNOWN_CONDITION)
  );
}

function compareNumbers(stack, operator) {
  const right = stack.pop();
  const left = stack.pop();
  if (!isProofNumber(left) || !isProofNumber(right)) {
    return false;
  }
  let order = 0;
  if (left !== right) {
    const a = knownNumberValue(left);
    const b = knownNumberValue(right);
    if (typeof a !== "number" || typeof b !== "number") {
      stack.push(UNKNOWN_CONDITION);
      return true;
    }
    order = Math.sign(a - b);
  }
  const test = {
    eq: order === 0,
    ge: order >= 0,
    gt: order > 0,
    le: order <= 0,
    lt: order < 0,
    ne: order !== 0,
  };
  stack.push(test[operator]);
  return true;
}

function preserveNumericOperand(stack, operator) {
  const right = stack.pop();
  const left = stack.pop();
  if (!isProofNumber(left) || !isProofNumber(right)) {
    return false;
  }
  const identity = operator === "mul" ? 1 : 0;
  if (right === identity) {
    stack.push(left);
    return true;
  }
  if (operator !== "sub" && left === identity) {
    stack.push(right);
    return true;
  }
  // Only fold bounded constants. The integer identities above also preserve
  // an input argument's numeric type. A real literal can promote an integer.
  const a = knownNumberValue(left);
  const b = knownNumberValue(right);
  if (typeof a !== "number" || typeof b !== "number") {
    return false;
  }
  let value;
  if (operator === "add") {
    value = a + b;
  } else if (operator === "sub") {
    value = a - b;
  } else {
    value = a * b;
  }
  if (Math.abs(value) > MAX_LITERAL_RESULT) {
    return false;
  }
  if (isProofReal(left) || isProofReal(right)) {
    const real = makeProofReal(value);
    if (!real) {
      return false;
    }
    // Addition and subtraction on this bounded binary grid are exact in
    // binary64. For multiplication, verify the product as scaled integers.
    if (
      operator === "mul" &&
      BigInt(value * REAL_SCALE) * REAL_SCALE_BIGINT !==
        BigInt(a * REAL_SCALE) * BigInt(b * REAL_SCALE)
    ) {
      return false;
    }
    stack.push(real);
  } else {
    stack.push(value);
  }
  return true;
}

function applyStackProofRule(stack, operator) {
  if (COMPARISON_WORDS.has(operator)) {
    return compareNumbers(stack, operator);
  }
  switch (operator) {
    case "dup":
      if (!stack.length) {
        return false;
      }
      stack.push(stack.at(-1));
      return true;
    case "exch": {
      const top = stack.length - 1;
      if (top < 1) {
        return false;
      }
      [stack[top], stack[top - 1]] = [stack[top - 1], stack[top]];
      return true;
    }
    case "pop":
      return stack.pop() !== undefined;
    case "index": {
      const index = stack.pop();
      if (!Number.isInteger(index) || index < 0 || index >= stack.length) {
        return false;
      }
      stack.push(stack.at(-1 - index));
      return true;
    }
    case "copy": {
      const count = stack.pop();
      if (!Number.isInteger(count) || count < 0 || count > stack.length) {
        return false;
      }
      if (count) {
        stack.push(...stack.slice(-count));
      }
      return true;
    }
    case "roll": {
      const shift = stack.pop();
      const count = stack.pop();
      if (
        !Number.isInteger(shift) ||
        !Number.isInteger(count) ||
        count <= 0 ||
        count > stack.length
      ) {
        return false;
      }
      const up = ((shift % count) + count) % count;
      if (up) {
        const rotation = stack.splice(-up);
        stack.splice(stack.length - count + up, 0, ...rotation);
      }
      return true;
    }
    case "add":
    case "sub":
    case "mul":
      return preserveNumericOperand(stack, operator);
    case "neg": {
      const value = stack.pop();
      if (isProofReal(value)) {
        stack.push(makeProofReal(-value.real));
        return true;
      }
      // Negating the smallest PostScript integer promotes it to a real.
      // Only a bounded literal has a verified range for this operation.
      if (typeof value !== "number") {
        return false;
      }
      stack.push(-value);
      return true;
    }
    default:
      return false;
  }
}

function matchingStacks(first, second) {
  return (
    first.length === second.length &&
    first.every((value, i) => {
      const other = second[i];
      return (
        value === other ||
        (isProofReal(value) && isProofReal(other) && value.real === other.real)
      );
    })
  );
}

function proveBranches({ whenTrue, whenFalse }, stack, budget) {
  const condition = stack.pop();
  if (typeof condition === "boolean") {
    return proveStackEffects(condition ? whenTrue : whenFalse, stack, budget);
  }
  if (condition !== UNKNOWN_CONDITION || --budget.branches < 0) {
    return false;
  }
  const alternate = stack.slice();
  return (
    proveStackEffects(whenTrue, stack, budget) &&
    proveStackEffects(whenFalse, alternate, budget) &&
    matchingStacks(stack, alternate)
  );
}

function proveFor(body, stack, budget) {
  const boundary = stack.pop();
  const step = stack.pop();
  const start = stack.pop();
  const limit = knownNumberValue(boundary);
  const increment = knownNumberValue(step);
  const initial = knownNumberValue(start);
  const realCounters = isProofReal(start) || isProofReal(step);
  if (
    ![initial, increment, limit].every(value => typeof value === "number") ||
    increment === 0 ||
    (!realCounters && isProofReal(boundary))
  ) {
    return false;
  }
  const withinRange = value =>
    increment > 0 ? value <= limit : value >= limit;
  if (!withinRange(initial)) {
    return true;
  }

  const proveProgression = (target, realFirst) => {
    let value = initial;
    let real = realFirst;
    while (withinRange(value)) {
      if (--budget.work < 0 || target.length === MAX_PROOF_STACK) {
        return false;
      }
      target.push(real ? { real: value || 0 } : value);
      if (!proveStackEffects(body, target, budget)) {
        return false;
      }
      // Check every update, including the value used to exit the loop.
      value += increment;
      if (realCounters && Math.fround(value) !== value) {
        return false;
      }
      real = realCounters;
    }
    return true;
  };

  if (realCounters && !isProofReal(start)) {
    // With an integer start and a real step, allow either an integer first
    // counter or conversion before the first iteration, only if both agree.
    if (--budget.branches < 0) {
      return false;
    }
    const alternate = stack.slice();
    return (
      proveProgression(stack, true) &&
      proveProgression(alternate, false) &&
      matchingStacks(stack, alternate)
    );
  }
  return proveProgression(stack, realCounters);
}

function proveLoop({ loop, body }, stack, budget) {
  if (loop === "for") {
    return proveFor(body, stack, budget);
  }
  const count = stack.pop();
  if (!Number.isInteger(count) || count < 0 || count > budget.work) {
    return false;
  }
  // Charge each iteration, including empty bodies, against the same budget
  // used by nested blocks.
  budget.work -= count;
  for (let i = 0; i < count; i++) {
    if (!proveStackEffects(body, stack, budget)) {
      return false;
    }
  }
  return true;
}

function proveStackEffects(operations, stack, budget) {
  for (const operation of operations) {
    if (--budget.work < 0) {
      return false;
    }
    if (
      typeof operation === "number" ||
      typeof operation === "boolean" ||
      isProofReal(operation)
    ) {
      stack.push(operation);
    } else if (typeof operation === "object") {
      const verified =
        "loop" in operation
          ? proveLoop(operation, stack, budget)
          : proveBranches(operation, stack, budget);
      if (!verified) {
        return false;
      }
    } else if (!applyStackProofRule(stack, operation)) {
      return false;
    }
    if (stack.length > MAX_PROOF_STACK) {
      return false;
    }
  }
  return true;
}

// For unrecognized extensions, Adobe Type 1 §8 specifies a fallback that
// returns the original arguments in order, discarding unrequested ones.
// Verify that the stack contains precisely the corresponding top argument
// slots. No PostScript code runs, and uncertain branches must merge into
// the same abstract state before the next operation is checked.
function type1OtherSubrStackReturns(tokens) {
  if (!tokens.length || tokens.length > MAX_OTHER_SUBR_TOKENS) {
    return null;
  }
  const operations = parseProofBlock(tokens, { at: 0 }, 0);
  if (!operations) {
    return null;
  }
  const input = [];
  const returns = new Int8Array(MAX_ARGUMENTS + 1).fill(-1);
  let proven = false;
  for (let count = 0; count <= MAX_ARGUMENTS; count++) {
    const stack = input.slice();
    if (
      proveStackEffects(operations, stack, {
        work: MAX_PROOF_WORK,
        branches: MAX_UNKNOWN_BRANCHES,
      }) &&
      stack.length <= count &&
      matchingStacks(stack, input.slice(count - stack.length))
    ) {
      returns[count] = stack.length;
      proven = true;
    }
    input.push(Symbol());
  }
  return proven ? returns : null;
}

export {
  MAX_OTHER_SUBR_TOKENS,
  OTHER_SUBR_STACK_WORDS,
  type1OtherSubrStackReturns,
};
