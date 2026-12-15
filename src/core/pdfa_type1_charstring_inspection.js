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
  checkType1CounterControl,
  MAX_TYPE1_COUNTER_ARGS,
} from "./pdfa_type1_counter_inspection.js";
import { StandardEncoding } from "./encodings.js";

// Adobe Type 1 Font Format, sections 3.3, 6.1–6.4 and 8.1.
const MAX_STACK = 24;
const MAX_SUBR_DEPTH = 10;
const MAX_OPERAND = 32000;
const MAX_COORDINATE = 2000;
const MAX_STEPS = 16384;
const FLEX_POINTS = 7;
const ESCAPE = 12 << 8;
const DOTSECTION = ESCAPE + 0;
const VSTEM3 = ESCAPE + 1;
const HSTEM3 = ESCAPE + 2;
const SEAC = ESCAPE + 6;
const SBW = ESCAPE + 7;
const DIV = ESCAPE + 12;
const CALLOTHERSUBR = ESCAPE + 16;
const POP = ESCAPE + 17;
const SETCURRENTPOINT = ESCAPE + 33;

const FLEX_SUBRS = [
  [142, 139, 12, 16, 12, 17, 12, 17, 12, 33, 11],
  [139, 140, 12, 16, 11],
  [139, 141, 12, 16, 11],
  [11],
];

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

function isMove(operator) {
  return operator === 4 || operator === 21 || operator === 22;
}

function extendBBox(box, { x, y }) {
  if (!box) {
    return [x, y, x, y];
  }
  box[0] = Math.min(box[0], x);
  box[1] = Math.min(box[1], y);
  box[2] = Math.max(box[2], x);
  box[3] = Math.max(box[3], y);
  return box;
}

function includePoint(bounds, point, endpoint = true) {
  bounds.controlBBox = extendBBox(bounds.controlBBox, point);
  if (endpoint) {
    bounds.endpointBBox = extendBBox(bounds.endpointBBox, point);
  }
}

function curve(point, bounds, dx1, dy1, dx2, dy2, dx3, dy3) {
  if (!movePoint(point, dx1, dy1)) {
    return false;
  }
  if (bounds) {
    includePoint(bounds, point, false);
  }
  if (!movePoint(point, dx2, dy2)) {
    return false;
  }
  if (bounds) {
    includePoint(bounds, point, false);
  }
  return movePoint(point, dx3, dy3);
}

function checkPath(operator, args, point, bounds) {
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
      return curve(point, bounds, ...args);
    case 30: // vhcurveto
      return curve(point, bounds, 0, args[0], args[1], args[2], args[3], 0);
    case 31: // hvcurveto
      return curve(point, bounds, args[0], 0, args[1], args[2], 0, args[3]);
    case 9: // closepath keeps the previous current point in Type 1.
      return true;
  }
  return false;
}

function sameCoordinate(left, right) {
  return Math.abs(left - right) <= 1e-8;
}

function withinFlexExtreme(baseline, extreme, control) {
  if (sameCoordinate(baseline, extreme)) {
    return sameCoordinate(control, extreme);
  }
  return Math.sign(extreme - baseline) * (control - extreme) <= 1e-8;
}

function flexHeight(start, points) {
  const [reference, outerLeft, left, join, right, outerRight, end] = points;
  // Adobe §8.3 constrains the curve pair to a horizontal or vertical axis,
  // with the reference point directly opposite the join on that axis.
  if (
    sameCoordinate(start.y, end.y) &&
    sameCoordinate(reference.y, start.y) &&
    sameCoordinate(reference.x, join.x) &&
    sameCoordinate(left.y, join.y) &&
    sameCoordinate(right.y, join.y) &&
    withinFlexExtreme(start.y, join.y, outerLeft.y) &&
    withinFlexExtreme(start.y, join.y, outerRight.y)
  ) {
    return Math.abs(join.y - start.y);
  }
  if (
    sameCoordinate(start.x, end.x) &&
    sameCoordinate(reference.x, start.x) &&
    sameCoordinate(reference.y, join.y) &&
    sameCoordinate(left.x, join.x) &&
    sameCoordinate(right.x, join.x) &&
    withinFlexExtreme(start.x, join.x, outerLeft.x) &&
    withinFlexExtreme(start.x, join.x, outerRight.x)
  ) {
    return Math.abs(join.x - start.x);
  }
  return Infinity;
}

function verifiedFlexSubrs(getSubr) {
  return FLEX_SUBRS.every((expected, index) => {
    const body = getSubr(index);
    return (
      body?.length === expected.length &&
      expected.every((value, offset) => body[offset] === value)
    );
  });
}

function callFlex(
  flex,
  index,
  count,
  stack,
  point,
  hasPathPoint,
  bounds,
  mode,
  blueShift
) {
  const expected = index === 0 ? 3 : 0;
  if (count !== expected || stack.length !== count) {
    return "fail";
  }
  if (index === 1) {
    if (!hasPathPoint || flex.start) {
      return "fail";
    }
    flex.start = { ...point };
    return null;
  }
  if (!flex.start) {
    return "fail";
  }
  if (index === 2) {
    if (!flex.awaitingCapture || flex.points.length >= FLEX_POINTS) {
      return "fail";
    }
    flex.points.push({ ...point });
    flex.awaitingCapture = false;
    return null;
  }
  const [threshold, x, y] = stack;
  if (
    flex.points.length !== FLEX_POINTS ||
    flex.awaitingCapture ||
    !sameCoordinate(point.x, x) ||
    !sameCoordinate(point.y, y) ||
    Math.abs(threshold) > MAX_OPERAND
  ) {
    return "fail";
  }
  const height = flexHeight(flex.start, flex.points);
  if (height > 20) {
    return "fail";
  }
  if (
    !Number.isFinite(blueShift) ||
    (mode === "curve-only" && threshold !== 0)
  ) {
    return "unknown";
  }
  if (blueShift <= height) {
    return "fail";
  }
  if (bounds) {
    // Both Adobe Flex curves and the possible straight-line replacement
    // fit within the control hull. Their outer endpoints are guaranteed.
    includePoint(bounds, flex.start);
    for (let i = 1; i < FLEX_POINTS - 1; i++) {
      includePoint(bounds, flex.points[i], mode === "curve-only" && i === 3);
    }
    includePoint(bounds, point);
  }
  stack.length = 0;
  flex.start = null;
  flex.points.length = 0;
  flex.results = [y, x];
  return null;
}

// Inspect the decoded original program. getSubr returns decoded bytes,
// undefined for a missing definition, or null when it cannot be verified.
// The stack and point state cross Subrs calls. No path is rendered and no
// PostScript procedures from OtherSubrs are interpreted.
function inspectPdfAType1CharString(
  bytes,
  getSubr,
  {
    otherSubrsCount,
    otherSubrsHintReplacement = false,
    otherSubrsFlex = null,
    otherSubrsCounterControl = false,
    otherSubrsIdentity,
    blueShift = 7,
    inspectSeac,
    onOutline,
    budget,
  } = {}
) {
  const frames = [{ bytes, offset: 0, index: null, hintsOnly: false }];
  const activeSubrs = new Set();
  const stack = [];
  const point = { x: 0, y: 0 };
  const bounds = onOutline ? { controlBBox: null, endpointBBox: null } : null;
  const flex = {
    start: null,
    points: [],
    awaitingCapture: false,
    results: null,
  };
  let flexSubrs;
  let metrics = null;
  let hasPathPoint = false;
  let dotsection = false;
  let counterAllowed = false;
  let counterChunks = null;
  let counterValues = 0;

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
      if (
        flex.results ||
        !Number.isFinite(number) ||
        stack.length === MAX_STACK
      ) {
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

    if (flex.results) {
      if (operator === POP && flex.results.length) {
        stack.push(flex.results.pop());
        continue;
      }
      if (
        operator !== SETCURRENTPOINT ||
        flex.results.length !== 0 ||
        stack.length !== 2
      ) {
        return "fail";
      }
      [point.x, point.y] = stack;
      stack.length = 0;
      flex.results = null;
      continue;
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
          !metrics ||
          !Number.isInteger(count) ||
          count < 0 ||
          count > stack.length ||
          (Number.isInteger(otherSubrsCount) && index >= otherSubrsCount)
        ) {
          return "fail";
        }
        if (index < 3) {
          if (!otherSubrsFlex) {
            return "unknown";
          }
          if (counterChunks) {
            return "fail";
          }
          counterAllowed = false;
          flexSubrs ??= verifiedFlexSubrs(getSubr);
          if (!flexSubrs) {
            return "unknown";
          }
          const result = callFlex(
            flex,
            index,
            count,
            stack,
            point,
            hasPathPoint,
            bounds,
            otherSubrsFlex,
            blueShift
          );
          if (result) {
            return result;
          }
          continue;
        }
        if (flex.start) {
          return "fail";
        }
        if (index === 12 || index === 13) {
          if (!otherSubrsCounterControl) {
            return "unknown";
          }
          if (
            !counterAllowed ||
            count !== stack.length ||
            stack.some(value => Math.abs(value) > MAX_OPERAND)
          ) {
            return "fail";
          }
          counterValues += count;
          if (counterValues > MAX_TYPE1_COUNTER_ARGS) {
            return "unknown";
          }
          (counterChunks ??= []).push(stack.splice(0));
          if (index === 13) {
            const result = checkType1CounterControl(
              counterChunks.reverse().flat()
            );
            if (result !== "pass") {
              return result;
            }
            counterChunks = null;
            counterAllowed = false;
          }
          continue;
        }
        if (counterChunks) {
          return "fail";
        }
        counterAllowed = false;
        if (index >= 32 && otherSubrsIdentity?.has(index)) {
          // A verified literal empty procedure and the no-PS argument
          // fallback have the same effect only when all arguments are
          // immediately popped back, leaving no PostScript stack state.
          for (let i = 0; i < count; i++) {
            if (
              frame.bytes[frame.offset] !== 12 ||
              frame.bytes[frame.offset + 1] !== 17
            ) {
              return "unknown";
            }
            frame.offset += 2;
          }
          continue;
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
      const vertical = operator === SBW;
      if (metrics || !movePoint(point, stack[0], vertical ? stack[1] : 0)) {
        return "fail";
      }
      metrics = {
        sbx: point.x,
        sby: point.y,
        wx: stack[vertical ? 2 : 1],
        wy: vertical ? stack[3] : 0,
      };
      counterAllowed = true;
      stack.length = 0;
      continue;
    }
    if (!metrics || counterChunks) {
      return "fail";
    }
    counterAllowed = false;
    if (flex.start) {
      if (
        !isMove(operator) ||
        flex.awaitingCapture ||
        flex.points.length >= FLEX_POINTS ||
        !checkPath(operator, stack, point, null)
      ) {
        return "fail";
      }
      flex.awaitingCapture = true;
    } else if (operator === 14 || operator === SEAC) {
      if (
        dotsection ||
        frames.some(item => item.offset !== item.bytes.length)
      ) {
        return "fail";
      }
      if (operator === 14) {
        if (onOutline) {
          onOutline({ metrics, ...bounds });
        }
        return "pass";
      }
      const [asb, adx, ady, base, accent] = stack;
      if (
        !Number.isInteger(base) ||
        !StandardEncoding[base] ||
        !Number.isInteger(accent) ||
        !StandardEncoding[accent]
      ) {
        return "fail";
      }
      if (hasPathPoint || !inspectSeac) {
        return "unknown";
      }
      const composition = inspectSeac({ asb, adx, ady, base, accent, metrics });
      if (composition.status === "pass" && onOutline) {
        onOutline({
          metrics,
          controlBBox: composition.controlBBox,
          endpointBBox: composition.endpointBBox,
        });
      }
      return composition.status;
    } else if (operator === DOTSECTION) {
      if (!hasPathPoint) {
        return "fail";
      }
      dotsection = !dotsection;
    } else if (!isHint(operator)) {
      const moving = isMove(operator);
      if (!moving && !hasPathPoint) {
        return "fail";
      }
      // Move-only contours do not contribute ink. Closepath cannot enlarge
      // the accumulated bounds because both of its endpoints are on the path.
      const pathBounds = moving || operator === 9 ? null : bounds;
      if (pathBounds) {
        includePoint(pathBounds, point);
      }
      if (!checkPath(operator, stack, point, pathBounds)) {
        return "fail";
      }
      if (pathBounds) {
        includePoint(pathBounds, point);
      }
      hasPathPoint = true;
    }
    stack.length = 0;
  }
  return "unknown";
}

export { inspectPdfAType1CharString };
