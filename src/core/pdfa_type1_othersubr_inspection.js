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

const MAX_OTHER_SUBR_OPERATIONS = 24;
const MAX_ARGUMENTS = 22;
const MAX_PROOF_STACK = 48;
const MAX_LITERAL_RESULT = 32767;
const OTHER_SUBR_STACK_WORDS = new Set([
  "add",
  "copy",
  "dup",
  "exch",
  "index",
  "mul",
  "neg",
  "pop",
  "roll",
  "sub",
]);

function parseType1StackToken(token) {
  if (OTHER_SUBR_STACK_WORDS.has(token)) {
    return token;
  }
  return /^[+-]?\d{1,2}$/.test(token) ? Number(token) : undefined;
}

function preserveNumericOperand(stack, operator) {
  const right = stack.pop();
  const left = stack.pop();
  if (left === undefined || right === undefined) {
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

function preservesArguments(operations, input) {
  const stack = input.slice();
  for (const operation of operations) {
    if (typeof operation === "number") {
      stack.push(operation);
    } else if (!applyStackProofRule(stack, operation)) {
      return false;
    }
    if (stack.length > MAX_PROOF_STACK) {
      return false;
    }
  }
  return (
    stack.length === input.length &&
    input.every((value, i) => value === stack[i])
  );
}

// For unrecognized extensions, Adobe Type 1 §8 specifies a fallback that
// returns the original arguments in order. Prove the same result and no
// access to the caller's stack. This analysis uses only symbolic argument
// slots and bounded literal integers. It never evaluates PostScript.
function type1OtherSubrIdentityMask(operations) {
  const input = [];
  let mask = 0;
  for (let count = 0; count <= MAX_ARGUMENTS; count++) {
    if (preservesArguments(operations, input)) {
      mask |= 1 << count;
    }
    input.push(Symbol());
  }
  return mask;
}

export {
  MAX_OTHER_SUBR_OPERATIONS,
  OTHER_SUBR_STACK_WORDS,
  parseType1StackToken,
  type1OtherSubrIdentityMask,
};
