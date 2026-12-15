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
const UNKNOWN_CONDITION = Symbol();
const COMPARISON_WORDS = new Set(["eq", "ge", "gt", "le", "lt", "ne"]);
const OTHER_SUBR_STACK_WORDS = new Set([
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

function parseType1StackToken(token) {
  if (token === "true" || token === "false") {
    return token === "true";
  }
  if (
    OTHER_SUBR_STACK_WORDS.has(token) &&
    token !== "for" &&
    token !== "if" &&
    token !== "ifelse" &&
    token !== "repeat"
  ) {
    return token;
  }
  return /^[+-]?\d{1,2}$/.test(token) ? Number(token) : undefined;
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

function isProofNumber(value) {
  return (
    typeof value === "number" ||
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
    if (typeof left !== "number" || typeof right !== "number") {
      stack.push(UNKNOWN_CONDITION);
      return true;
    }
    order = Math.sign(left - right);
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
  // Only fold bounded literal integers. The neutral operations above also
  // preserve the object's numeric type for a symbolic input argument.
  if (typeof left !== "number" || typeof right !== "number") {
    return false;
  }
  let value;
  if (operator === "add") {
    value = left + right;
  } else if (operator === "sub") {
    value = left - right;
  } else {
    value = left * right;
  }
  if (Math.abs(value) > MAX_LITERAL_RESULT) {
    return false;
  }
  stack.push(value);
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
    first.every((value, i) => value === second[i])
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

function proveLoop({ loop, body }, stack, budget) {
  let count, initial, increment;
  if (loop === "for") {
    const limit = stack.pop();
    increment = stack.pop();
    initial = stack.pop();
    if (
      ![initial, increment, limit].every(Number.isInteger) ||
      increment === 0
    ) {
      return false;
    }
    // The integer proof domain bounds all three operands. Include the limit
    // when the step reaches it, and skip ranges that start beyond the limit.
    count = Math.max(0, Math.floor((limit - initial) / increment) + 1);
  } else {
    count = stack.pop();
  }
  if (!Number.isInteger(count) || count < 0 || count > budget.work) {
    return false;
  }
  // Charge each iteration, including empty bodies, against the same budget
  // used by nested blocks.
  budget.work -= count;
  for (let i = 0; i < count; i++) {
    if (loop === "for") {
      if (stack.length === MAX_PROOF_STACK) {
        return false;
      }
      stack.push(initial + i * increment);
    }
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
    if (typeof operation === "number" || typeof operation === "boolean") {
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
