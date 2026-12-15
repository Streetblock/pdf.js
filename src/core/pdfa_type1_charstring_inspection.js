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

import { StandardEncoding } from "./encodings.js";

// Adobe Type 1 Font Format, sections 3.3, 6.1–6.4 and 8.1.
const MAX_STACK = 24;
const MAX_SUBR_DEPTH = 10;
const MAX_OPERAND = 32000;
const MAX_COORDINATE = 2000;
const MAX_STEPS = 16384;
const ESCAPE = 12 << 8;
const DOTSECTION = ESCAPE + 0;
const VSTEM3 = ESCAPE + 1;
const HSTEM3 = ESCAPE + 2;
const SEAC = ESCAPE + 6;
const SBW = ESCAPE + 7;
const DIV = ESCAPE + 12;
const CALLOTHERSUBR = ESCAPE + 16;

const ARITY = new Map([
  [1, 2], // hstem
  [3, 2], // vstem
  [4, 1], // vmoveto
  [5, 2], // rlineto
  [6, 1], // hlineto
  [7, 1], // vlineto
  [8, 6], // rrcurveto
  [9, 0], // closepath
  [13, 2], // hsbw
  [14, 0], // endchar
  [21, 2], // rmoveto
  [22, 1], // hmoveto
  [30, 4], // vhcurveto
  [31, 4], // hvcurveto
  [DOTSECTION, 0],
  [VSTEM3, 6],
  [HSTEM3, 6],
  [SEAC, 5],
  [SBW, 4],
]);

function readNumber(frame, first) {
  const { bytes } = frame;
  if (first < 247) {
    return first - 139;
  }
  const size = first === 255 ? 4 : 1;
  if (frame.offset + size > bytes.length) {
    return NaN;
  }
  const next = bytes[frame.offset++];
  if (first < 251) {
    return (first - 247) * 256 + next + 108;
  }
  if (first < 255) {
    return -((first - 251) * 256 + next + 108);
  }
  return (
    (next << 24) |
    (bytes[frame.offset++] << 16) |
    (bytes[frame.offset++] << 8) |
    bytes[frame.offset++]
  );
}

function movePoint(point, dx, dy) {
  point.x += dx;
  point.y += dy;
  return (
    Math.abs(point.x) <= MAX_COORDINATE && Math.abs(point.y) <= MAX_COORDINATE
  );
}

function isHint(operator) {
  return (
    operator === 1 ||
    operator === 3 ||
    operator === VSTEM3 ||
    operator === HSTEM3
  );
}

function checkPath(operator, args, point) {
  switch (operator) {
    case 4: // vmoveto
    case 7: // vlineto
      return movePoint(point, 0, args[0]);
    case 6: // hlineto
    case 22: // hmoveto
      return movePoint(point, args[0], 0);
    case 5: // rlineto
    case 21: // rmoveto
      return movePoint(point, args[0], args[1]);
    case 8: // rrcurveto
      return (
        movePoint(point, args[0], args[1]) &&
        movePoint(point, args[2], args[3]) &&
        movePoint(point, args[4], args[5])
      );
    case 30: // vhcurveto
      return (
        movePoint(point, 0, args[0]) &&
        movePoint(point, args[1], args[2]) &&
        movePoint(point, args[3], 0)
      );
    case 31: // hvcurveto
      return (
        movePoint(point, args[0], 0) &&
        movePoint(point, args[1], args[2]) &&
        movePoint(point, 0, args[3])
      );
    case 9: // closepath keeps the previous current point in Type 1.
      return true;
  }
  return false;
}

// Inspect the decoded original program. getSubr returns decoded bytes,
// undefined for a missing definition, or null when it cannot be verified.
// The stack and point state cross Subrs calls. No path is rendered and no
// PostScript procedures from OtherSubrs are interpreted.
function inspectPdfAType1CharString(
  bytes,
  getSubr,
  { otherSubrsCount, otherSubrsHintReplacement = false, budget } = {}
) {
  const frames = [{ bytes, offset: 0, index: null, hintsOnly: false }];
  const activeSubrs = new Set();
  const stack = [];
  const point = { x: 0, y: 0 };
  let hasWidth = false;
  let hasPathPoint = false;
  let dotsection = false;

  for (let steps = 0; steps < MAX_STEPS; steps++) {
    if (budget) {
      if (budget.remaining <= 0) {
        return "unknown";
      }
      budget.remaining--;
    }
    const frame = frames.at(-1);
    if (frame.offset >= frame.bytes.length) {
      // Falling through a glyph or a called Subr is not a valid exit.
      return "fail";
    }
    const first = frame.bytes[frame.offset++];
    if (first >= 32) {
      const number = readNumber(frame, first);
      if (!Number.isFinite(number) || stack.length === MAX_STACK) {
        return "fail";
      }
      stack.push(number);
      continue;
    }
    let operator = first;
    if (first === 12) {
      if (frame.offset === frame.bytes.length) {
        return "fail";
      }
      operator = ESCAPE + frame.bytes[frame.offset++];
    }

    if (operator === DIV) {
      if (stack.length < 2) {
        return "fail";
      }
      const divisor = stack.pop();
      const dividend = stack.pop();
      if (divisor === 0) {
        return "fail";
      }
      const quotient = dividend / divisor;
      if (!Number.isFinite(quotient) || (dividend !== 0 && quotient === 0)) {
        return "unknown";
      }
      if (
        Math.abs(quotient) >= MAX_OPERAND &&
        Math.max(Math.abs(divisor), Math.abs(dividend)) > MAX_OPERAND
      ) {
        return "fail";
      }
      stack.push(quotient);
      continue;
    }

    if (operator === 11) {
      // return
      if (
        frame.index === null ||
        frame.offset !== frame.bytes.length ||
        (frame.hintsOnly && !frames.at(-2).hintsOnly && stack.length !== 0)
      ) {
        return "fail";
      }
      activeSubrs.delete(frame.index);
      frames.pop();
      continue;
    }

    if (frame.hintsOnly && operator !== 10 && !isHint(operator)) {
      // A replacement may change the hints, not the glyph's geometry.
      return "fail";
    }

    if (operator === 10 || operator === CALLOTHERSUBR) {
      let index = stack.pop();
      if (!Number.isInteger(index) || index < 0 || index > MAX_OPERAND) {
        return "fail";
      }
      const hintReplacement = operator === CALLOTHERSUBR;
      if (hintReplacement) {
        const count = stack.pop();
        if (
          !hasWidth ||
          !Number.isInteger(count) ||
          count < 0 ||
          count > stack.length ||
          (Number.isInteger(otherSubrsCount) && index >= otherSubrsCount)
        ) {
          return "fail";
        }
        if (index !== 3 || !otherSubrsHintReplacement) {
          return "unknown";
        }
        if (count !== 1) {
          return "fail";
        }
        if (
          stack.length !== 1 ||
          frame.bytes[frame.offset] !== 12 ||
          frame.bytes[frame.offset + 1] !== 17 ||
          frame.bytes[frame.offset + 2] !== 10
        ) {
          return "unknown";
        }
        const fallback = getSubr(3);
        if (!fallback || fallback.length !== 1 || fallback[0] !== 11) {
          return "unknown";
        }
        // The recognized OtherSubr can return the requested index or the
        // no-op Subr 3. URW also uses index 3 to discard hints without a
        // replacement. Verify any requested branch with hints-only state.
        index = stack.pop();
        if (!Number.isInteger(index) || index < 3 || index > MAX_OPERAND) {
          return "fail";
        }
        frame.offset += 3;
      }
      if (activeSubrs.has(index) || frames.length > MAX_SUBR_DEPTH) {
        return "fail";
      }
      const subr = getSubr(index);
      if (subr === undefined) {
        return "fail";
      }
      if (subr === null) {
        return "unknown";
      }
      activeSubrs.add(index);
      frames.push({
        bytes: subr,
        offset: 0,
        index,
        hintsOnly: hintReplacement || frame.hintsOnly,
      });
      continue;
    }

    if (stack.length !== ARITY.get(operator)) {
      return "fail";
    }
    if (stack.some(value => Math.abs(value) > MAX_OPERAND)) {
      return "fail";
    }
    if (operator === 13 || operator === SBW) {
      if (
        hasWidth ||
        !movePoint(point, stack[0], operator === SBW ? stack[1] : 0)
      ) {
        return "fail";
      }
      hasWidth = true;
    } else if (!hasWidth) {
      return "fail";
    } else if (operator === 14 || operator === SEAC) {
      if (
        dotsection ||
        frames.some(item => item.offset !== item.bytes.length)
      ) {
        return "fail";
      }
      if (operator === 14) {
        return "pass";
      }
      const [, , , base, accent] = stack;
      if (
        !Number.isInteger(base) ||
        !StandardEncoding[base] ||
        !Number.isInteger(accent) ||
        !StandardEncoding[accent]
      ) {
        return "fail";
      }
      // Composition requires verifying the component glyphs and metrics.
      return "unknown";
    } else if (operator === DOTSECTION) {
      if (!hasPathPoint) {
        return "fail";
      }
      dotsection = !dotsection;
    } else if (!isHint(operator)) {
      const isMove = operator === 4 || operator === 21 || operator === 22;
      if ((!isMove && !hasPathPoint) || !checkPath(operator, stack, point)) {
        return "fail";
      }
      hasPathPoint = true;
    }
    stack.length = 0;
  }
  return "unknown";
}

export { inspectPdfAType1CharString };
