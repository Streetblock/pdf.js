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

import { bytesToString, stringToBytes } from "../shared/util.js";
import {
  ExpertCharset,
  ExpertSubsetCharset,
  ISOAdobeCharset,
} from "./charsets.js";
import { ExpertEncoding, StandardEncoding } from "./encodings.js";
import {
  MAX_OTHER_SUBR_TOKENS,
  OTHER_SUBR_STACK_WORDS,
  type1OtherSubrStackReturns,
} from "../../packages/pdfa-validator/index.js";
import { calculateSHA256 } from "./calculate_sha256.js";
import { CFFStandardStrings } from "./cff_parser.js";
import { decryptType1Eexec } from "./type1_parser.js";

const GLYPH_NAME = /^[\w.-]{1,127}$/;
const PS_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?$/i;
const PS_SPACE = /[\0\t\n\f\r ]/;
const PS_ENCODING_WORDS = new Set([
  "/StandardEncoding",
  "/array",
  "/begin",
  "/bind",
  "/currentdict",
  "/currentfile",
  "/def",
  "/dict",
  "/dup",
  "/eexec",
  "/end",
  "/exch",
  "/for",
  "/index",
  "/noaccess",
  "/put",
  "/readonly",
]);
const PRIVATE_HINT_WORDS = new Set([
  "/copy",
  "/exec",
  "/get",
  "/if",
  "/ifelse",
  "/known",
  "/lt",
  "/not",
  "/pop",
  "/systemdict",
  "/true",
]);

const STANDARD_FONT_KEYS = new Set([
  "/Encoding",
  "/FSType",
  "/FontBBox",
  "/FontInfo",
  "/FontMatrix",
  "/FontName",
  "/FontType",
  "/PaintType",
  "/StrokeWidth",
  "/UniqueID",
  "/WMode",
  "/XUID",
]);
const MAX_STEM_SNAP_VALUES = 12;
const MAX_TYPE1_HEADER = 128 * 1024;
const MAX_TYPE1_EEXEC = 4 * 1024 * 1024;
const MAX_TYPE1_TRAILER = 4096;
const MAX_TYPE1_ENTRIES = 65_535;
// Lower slots include the fixed Flex, hint, Counter Control and MM roles.
const FIRST_UNASSIGNED_OTHER_SUBR = 32;
const MAX_STACK_OTHER_SUBR_PROBES = 64;

const PRIVATE_LITERALS = new Set([
  "/BlueFuzz",
  "/BlueScale",
  "/BlueShift",
  "/BlueValues",
  "/ExpansionFactor",
  "/FamilyBlues",
  "/FamilyOtherBlues",
  "/ForceBold",
  "/ForceBoldThreshold",
  "/LanguageGroup",
  "/MinFeature",
  "/OtherBlues",
  "/RndStemUp",
  "/StdHW",
  "/StdVW",
  "/StemSnapH",
  "/StemSnapV",
  "/UniqueID",
  "/password",
]);

const PRIVATE_OPERATORS = new Map([
  ["/RD", ["string", "currentfile", "exch", "readstring", "pop"]],
  ["/-|", ["string", "currentfile", "exch", "readstring", "pop"]],
  ["/ND", ["noaccess", "def"]],
  ["/|-", ["noaccess", "def"]],
  ["/NP", ["noaccess", "put"]],
  ["/|", ["noaccess", "put"]],
]);

// A literal two-curve form of the Flex helpers. This has the fixed Flex
// stack contract with no device-dependent line substitution. The glyph
// verifier uses this evidence only when the Flex threshold is zero.
const CURVE_ONLY_FLEX = [
  [
    "grestore 16 dict begin pop /fx exch def /fy exch def",
    "/y6 exch def /x6 exch def /y5 exch def /x5 exch def",
    "/y4 exch def /x4 exch def /y3 exch def /x3 exch def",
    "/y2 exch def /x2 exch def /y1 exch def /x1 exch def pop pop",
    "x1 y1 x2 y2 x3 y3 curveto x4 y4 x5 y5 x6 y6 curveto fy fx end }",
  ].join(" "),
  "currentpoint gsave newpath moveto }",
  "currentpoint grestore currentpoint gsave newpath moveto }",
].map(procedure => procedure.split(" "));

// Adobe Type 1 Font Format, Appendix 3, version 1.1 Flex/Hint declaration.
// SHA-256 covers the complete token stream after the opening array delimiter,
// up to and including `def`, with comments removed and a single space
// between tokens. No PostScript source or procedures are installed.
const ADOBE_FLEX_TOKEN_COUNT = 1044;
const ADOBE_FLEX_SHA256 =
  "938ae739d10f28734ab70f8128ec5488d97893fb9e44b2b89fbf89db1ae58fc6";

function type1Lexer(text, bytes = null) {
  let pos = 0;
  const lexer =
    /[\0\t\n\f\r ]+|%[^\r\n]*|[[\]{}]|[^\0\t\n\f\r ()%[\]{}<>/]+|\/[^\0\t\n\f\r ()%[\]{}<>/]+/gy;

  function read() {
    while (pos < text.length) {
      if (text[pos] === "(") {
        let depth = 1;
        do {
          if (++pos >= text.length) {
            return undefined;
          }
          if (text[pos] === "\\") {
            pos++;
          } else if (text[pos] === "(") {
            depth++;
          } else if (text[pos] === ")") {
            depth--;
          }
        } while (depth);
        pos++;
        return "(string)";
      }
      lexer.lastIndex = pos;
      const token = lexer.exec(text)?.[0];
      if (!token) {
        return undefined;
      }
      pos = lexer.lastIndex;
      if (!PS_SPACE.test(token[0]) && token[0] !== "%") {
        return token;
      }
    }
    return null;
  }

  return {
    read,
    peek() {
      const start = pos;
      const token = read();
      pos = start;
      return token;
    },
    take(...expected) {
      const start = pos;
      if (expected.every(value => read() === value)) {
        return true;
      }
      pos = start;
      return false;
    },
    readCharString(length) {
      // Exactly one blank delimits the RD operator from its binary payload.
      const start = pos + 1;
      const end = start + length;
      if (!bytes || text[pos] !== " " || end > bytes.length) {
        return null;
      }
      pos = end;
      return bytes.subarray(start, end);
    },
  };
}

function tokenizeType1Header(header) {
  const tokens = [];
  const lexer = type1Lexer(header);
  for (let token; (token = lexer.read()) !== null;) {
    if (token === undefined) {
      return null;
    }
    tokens.push(token);
  }
  return tokens;
}

function readType1FontVector(tokens, start, end, size) {
  if (end - start !== size + 2 || !["[", "{"].includes(tokens[start])) {
    return null;
  }
  const values = tokens.slice(start + 1, end - 1);
  if (!values.every(token => PS_NUMBER.test(token))) {
    return null;
  }
  const vector = values.map(Number);
  return vector.every(Number.isFinite) ? vector : null;
}

// Match the literal Type 1 declarations inside the original Length1 bytes.
function readType1Header(bytes, length1, requireFontName = false) {
  if (
    !Number.isInteger(length1) ||
    length1 <= 0 ||
    length1 > MAX_TYPE1_HEADER ||
    length1 + 4 >= bytes.length
  ) {
    return null;
  }
  const header = bytesToString(bytes.subarray(0, length1));
  if (
    !/^%!(?:PS-AdobeFont|FontType1)-1\.\d+:[^\r\n]*(?:\r|\n)/.test(header) ||
    !/[\0\t\n\f\r ]eexec[\0\t\n\f\r ]+$/.test(header)
  ) {
    return null;
  }
  const tokens = tokenizeType1Header(header);
  if (!tokens) {
    return null;
  }
  const shadowsOperator = key =>
    PS_ENCODING_WORDS.has(key) ||
    (requireFontName && PRIVATE_HINT_WORDS.has(key));
  let at = 0;
  function take(...expected) {
    if (!expected.every((token, i) => tokens[at + i] === token)) {
      return false;
    }
    at += expected.length;
    return true;
  }
  function isLiteral(token) {
    return (
      token === "(string)" ||
      token === "true" ||
      token === "false" ||
      PS_NUMBER.test(token) ||
      token?.startsWith("/")
    );
  }
  function literalValue(depth) {
    const token = tokens[at++];
    if (depth > 4) {
      return false;
    }
    if (token === "[" || token === "{") {
      while (isLiteral(tokens[at])) {
        at++;
      }
      return take(token === "[" ? "]" : "}");
    }
    if (/^\d+$/.test(token) && take("dict", "dup", "begin")) {
      while (tokens[at]?.startsWith("/")) {
        const key = tokens[at++];
        if (shadowsOperator(key) || !literalValue(depth + 1) || !takeDef()) {
          return false;
        }
      }
      return take("end");
    }
    return isLiteral(token);
  }
  function takeDef() {
    if (tokens[at] === "readonly" || tokens[at] === "noaccess") {
      at++;
    }
    return take("def");
  }
  if (!/^\d+$/.test(tokens[at++]) || !take("dict")) {
    return null;
  }
  const duplicated = take("dup");
  if (!take("begin")) {
    return null;
  }
  let fontType = null;
  let fontName = null;
  let names = null;
  let fontBBox = null;
  let fontMatrix = null;
  let paintType = null;
  const keys = new Set();
  while (tokens[at]?.startsWith("/")) {
    const key = tokens[at++];
    if (keys.has(key) || shadowsOperator(key)) {
      return null;
    }
    keys.add(key);
    if (key === "/Encoding") {
      if (take("StandardEncoding")) {
        names = StandardEncoding.map(name => name || ".notdef");
      } else if (take("256", "array")) {
        names = new Array(256);
        if (
          take(
            "0",
            "1",
            "255",
            "{",
            "1",
            "index",
            "exch",
            "/.notdef",
            "put",
            "}"
          )
        ) {
          take("bind");
          if (!take("for")) {
            return null;
          }
          names.fill(".notdef");
        }
        while (take("dup")) {
          const index = tokens[at++];
          const name = tokens[at++];
          if (
            !/^\d{1,3}$/.test(index) ||
            +index > 255 ||
            name?.[0] !== "/" ||
            !GLYPH_NAME.test(name.slice(1)) ||
            !take("put")
          ) {
            return null;
          }
          names[+index] = name.slice(1);
        }
      } else {
        return null;
      }
    } else {
      const start = at;
      if (key === "/FontType") {
        fontType = tokens[at];
      } else if (key === "/FontName") {
        fontName = tokens[at];
      }
      if (!literalValue(0)) {
        return null;
      }
      if (key === "/FontBBox") {
        const bbox = readType1FontVector(tokens, start, at, 4);
        if (bbox && bbox[0] <= bbox[2] && bbox[1] <= bbox[3]) {
          fontBBox = bbox;
        }
      } else if (key === "/FontMatrix") {
        fontMatrix = readType1FontVector(tokens, start, at, 6);
      } else if (key === "/PaintType" && at === start + 1) {
        if (tokens[start] === "0" || tokens[start] === "2") {
          paintType = Number(tokens[start]);
        }
      }
    }
    if (!takeDef()) {
      return null;
    }
  }
  return fontType === "1" &&
    (!requireFontName || /^\/[\x21-\x7e]{1,127}$/.test(fontName)) &&
    (take("currentdict") || duplicated) &&
    take("end", "currentfile", "eexec") &&
    at === tokens.length &&
    names
    ? {
        encoding: names,
        fontBBox,
        fontMatrix,
        metricsOverride: keys.has("/Metrics") || keys.has("/Metrics2"),
        paintType,
        // Complex known OtherSubrs rely on PostScript's standard operator
        // names. An extra font dictionary key leaves that evidence open
        // without discarding the original literal glyph and subroutine data.
        standardOperators: [...keys].every(key => STANDARD_FONT_KEYS.has(key)),
      }
    : null;
}

function readType1Count(lexer) {
  const token = lexer.read();
  if (!/^\d{1,5}$/.test(token)) {
    return -1;
  }
  const count = Number(token);
  return count <= MAX_TYPE1_ENTRIES ? count : -1;
}

function takeType1Def(lexer) {
  if (!lexer.take("readonly")) {
    lexer.take("noaccess");
  }
  return lexer.take("def");
}

function readType1OtherSubrs(lexer, standardOperators) {
  if (!lexer.take("[")) {
    return null;
  }
  if (lexer.peek() === "systemdict") {
    return readAdobeFlexOtherSubrs(lexer);
  }
  let count = 0;
  let firstThreeEmpty = true;
  let hintReplacement = false;
  let curveOnlyFlex = true;
  let counterBufferEmpty = false;
  let counterControl = false;
  let stackProbes = 0;
  const identity = new Set();
  const stackReturns = new Map();
  // The procedures are literal values. Advance over balanced procedure
  // delimiters without interpreting their instructions.
  while (lexer.take("{")) {
    if (++count > MAX_TYPE1_ENTRIES) {
      return null;
    }
    const empty = lexer.take("}");
    if (count <= 3) {
      firstThreeEmpty &&= empty;
    }
    const knownFlex =
      !empty &&
      count <= 3 &&
      curveOnlyFlex &&
      lexer.take(...CURVE_ONLY_FLEX[count - 1]);
    if (count <= 3) {
      curveOnlyFlex &&= knownFlex;
    }
    const knownHint =
      !empty && count === 4 && firstThreeEmpty && takeUrwHintReplacement(lexer);
    if (count === 13) {
      counterBufferEmpty = empty;
    } else if (empty && count > FIRST_UNASSIGNED_OTHER_SUBR) {
      identity.add(count - 1);
    }
    const knownCounter =
      !empty && count === 14 && counterBufferEmpty && takeCounterControl(lexer);
    if (!empty && !knownFlex && !knownHint && !knownCounter) {
      const proveStack =
        standardOperators &&
        count > FIRST_UNASSIGNED_OTHER_SUBR &&
        stackProbes < MAX_STACK_OTHER_SUBR_PROBES;
      if (proveStack) {
        stackProbes++;
      }
      const returns = readType1LiteralProcedure(lexer, proveStack);
      if (returns === null) {
        return null;
      }
      if (returns) {
        stackReturns.set(count - 1, returns);
      }
    }
    hintReplacement ||= knownHint;
    counterControl ||= knownCounter;
    if (!lexer.take("executeonly")) {
      lexer.take("bind");
      lexer.take("executeonly");
    }
  }
  return lexer.take("]") && takeType1Def(lexer)
    ? {
        count,
        hintReplacement,
        counterControl,
        identity,
        stackReturns,
        flex: count >= 3 && curveOnlyFlex ? "curve-only" : null,
      }
    : null;
}

function readAdobeFlexOtherSubrs(lexer) {
  const tokens = [];
  for (let i = 0; i < ADOBE_FLEX_TOKEN_COUNT; i++) {
    const token = lexer.read();
    if (!token || token.length > 64) {
      return null;
    }
    tokens.push(token);
  }
  const bytes = stringToBytes(tokens.join(" "));
  const digest = Array.from(calculateSHA256(bytes, 0, bytes.length), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return digest === ADOBE_FLEX_SHA256
    ? {
        count: 4,
        hintReplacement: true,
        counterControl: false,
        identity: new Set(),
        flex: "standard",
      }
    : null;
}

function takeCounterControl(lexer) {
  // Match Adobe Technical Specification 5015 §2.2, OtherSubr 13. Only
  // the CharString verifier establishes the associated stack protocol.
  return lexer.take(
    "2",
    "{",
    "cvi",
    "{",
    "pop",
    "0",
    "lt",
    "{",
    "exit",
    "}",
    "if",
    "}",
    "loop",
    "}",
    "repeat",
    "}"
  );
}

function readType1LiteralProcedure(lexer, proveStack) {
  let depth = 1;
  let tokens = proveStack ? [] : null;
  while (depth) {
    const token = lexer.read();
    if (!token || depth > 16) {
      return null;
    }
    if (token === "{") {
      depth++;
    } else if (token === "}") {
      depth--;
    }
    if (depth && tokens) {
      if (tokens.length === MAX_OTHER_SUBR_TOKENS) {
        tokens = null;
      } else {
        tokens.push(token);
      }
    }
  }
  return tokens ? (type1OtherSubrStackReturns(tokens) ?? undefined) : undefined;
}

function takeUrwHintReplacement(lexer) {
  // Match the fixed URW OtherSubr 3 hint procedure as data. The caller can
  // model only its outline-independent hint effect, with no PostScript eval.
  return lexer.take(
    "systemdict",
    "/internaldict",
    "known",
    "not",
    "{",
    "pop",
    "3",
    "}",
    "{",
    "1183615869",
    "systemdict",
    "/internaldict",
    "get",
    "exec",
    "dup",
    "/startlock",
    "known",
    "{",
    "/startlock",
    "get",
    "exec",
    "}",
    "{",
    "dup",
    "/strtlck",
    "known",
    "{",
    "/strtlck",
    "get",
    "exec",
    "}",
    "{",
    "pop",
    "3",
    "}",
    "ifelse",
    "}",
    "ifelse",
    "}",
    "ifelse",
    "}"
  );
}

function readType1NumericItems(lexer, close, limit) {
  for (let count = 0; PS_NUMBER.test(lexer.peek()); count++) {
    if (count === limit) {
      return false;
    }
    lexer.read();
  }
  return lexer.take(close);
}

function takeStemSnapFallback(lexer) {
  // URW's legacy hint fallback checks the interpreter's StemSnapLength and
  // selects one of two literal numeric arrays. Recognize only that exact
  // calculation in a StemSnap assignment, without running PostScript.
  return (
    lexer.take("systemdict", "/internaldict", "known", "{") &&
    lexer.take("1183615869", "systemdict", "/internaldict", "get", "exec") &&
    lexer.take("/StemSnapLength", "2", "copy", "known") &&
    lexer.take("{", "get", "12", "lt", "}") &&
    lexer.take("{", "pop", "pop", "true", "}", "ifelse", "}") &&
    lexer.take("{", "true", "}", "ifelse", "{", "pop", "[") &&
    readType1NumericItems(lexer, "]", MAX_STEM_SNAP_VALUES) &&
    lexer.take("}", "if")
  );
}

function readType1Literal(lexer, key) {
  const first = lexer.read();
  if (first === "[" || first === "{") {
    const stemSnap = key === "/StemSnapH" || key === "/StemSnapV";
    const close = first === "[" ? "]" : "}";
    const limit = stemSnap ? MAX_STEM_SNAP_VALUES : MAX_TYPE1_ENTRIES;
    return (
      readType1NumericItems(lexer, close, limit) &&
      (!stemSnap ||
        lexer.peek() !== "systemdict" ||
        (first === "[" && takeStemSnapFallback(lexer))) &&
      takeType1Def(lexer)
    );
  }
  return (
    (PS_NUMBER.test(first) || first === "true" || first === "false") &&
    takeType1Def(lexer)
  );
}

function readType1CharString(lexer, aliases, lenIV) {
  const length = readType1Count(lexer);
  const operator = lexer.read();
  return length > lenIV &&
    (operator === "RD" || operator === "-|") &&
    aliases.has(`/${operator}`)
    ? lexer.readCharString(length)
    : null;
}

function finishType1Entry(lexer, aliases, names, operator) {
  const name = lexer.peek();
  if (names.includes(name) && aliases.has(`/${name}`)) {
    lexer.read();
    return true;
  }
  return lexer.take("noaccess", operator) || lexer.take(operator);
}

function readType1Subrs(lexer, aliases, lenIV) {
  const count = readType1Count(lexer);
  if (count < 0 || !lexer.take("array")) {
    return null;
  }
  const subrs = new Map();
  while (lexer.take("dup")) {
    const index = readType1Count(lexer);
    if (index < 0 || index >= count || subrs.has(index)) {
      return null;
    }
    const bytes = readType1CharString(lexer, aliases, lenIV);
    if (!bytes || !finishType1Entry(lexer, aliases, ["NP", "|"], "put")) {
      return null;
    }
    subrs.set(index, bytes);
  }
  // An allocated but unpopulated subroutine slot provides no glyph
  // definition. Recording CharStrings does not require resolving Subrs calls.
  return finishType1Entry(lexer, aliases, ["ND", "|-"], "def") ? subrs : null;
}

function readType1CharStrings(lexer, aliases, lenIV) {
  const count = readType1Count(lexer);
  if (count < 1 || !lexer.take("dict", "dup", "begin")) {
    return null;
  }
  const glyphs = new Map();
  while (!lexer.take("end")) {
    const key = lexer.read();
    const name = key?.slice(1);
    if (
      glyphs.size >= count ||
      key?.[0] !== "/" ||
      !GLYPH_NAME.test(name) ||
      glyphs.has(name) ||
      PRIVATE_OPERATORS.has(key) ||
      PS_ENCODING_WORDS.has(key)
    ) {
      return null;
    }
    const bytes = readType1CharString(lexer, aliases, lenIV);
    if (!bytes || !finishType1Entry(lexer, aliases, ["ND", "|-"], "def")) {
      return null;
    }
    glyphs.set(name, bytes);
  }
  return glyphs;
}

function readType1Private(lexer, standardOperators) {
  if (
    !lexer.take("dup", "/Private") ||
    readType1Count(lexer) < 1 ||
    !lexer.take("dict", "dup", "begin")
  ) {
    return null;
  }
  const aliases = new Set();
  const keys = new Set();
  let lenIV = 4;
  let blueShift = 7;
  let languageGroup = null;
  let rndStemUp = null;
  let subrs = null;
  let otherSubrs = null;
  while (!lexer.take("2", "index", "/CharStrings")) {
    const key = lexer.read();
    if (!key?.startsWith("/") || keys.has(key)) {
      return null;
    }
    keys.add(key);
    const body = PRIVATE_OPERATORS.get(key);
    if (body) {
      if (!lexer.take("{", ...body, "}")) {
        return null;
      }
      lexer.take("bind");
      lexer.take("executeonly");
      if (!lexer.take("def")) {
        return null;
      }
      aliases.add(key);
    } else if (key === "/lenIV") {
      lenIV = readType1Count(lexer);
      if (
        lenIV < 0 ||
        lenIV > 255 ||
        keys.has("/Subrs") ||
        !takeType1Def(lexer)
      ) {
        return null;
      }
    } else if (key === "/Subrs") {
      subrs = readType1Subrs(lexer, aliases, lenIV);
      if (!subrs) {
        return null;
      }
    } else if (key === "/OtherSubrs") {
      otherSubrs = readType1OtherSubrs(lexer, standardOperators);
      if (!otherSubrs) {
        return null;
      }
    } else {
      const value = lexer.peek();
      if (!PRIVATE_LITERALS.has(key) || !readType1Literal(lexer, key)) {
        return null;
      }
      if (key === "/BlueShift") {
        const number = /^\+?\d+$/.test(value) ? Number(value) : NaN;
        blueShift = Number.isSafeInteger(number) ? number : null;
      } else if (key === "/LanguageGroup") {
        languageGroup = value;
      } else if (key === "/RndStemUp") {
        rndStemUp = value;
      }
    }
  }
  const glyphs = readType1CharStrings(lexer, aliases, lenIV);
  if (!glyphs?.has(".notdef") || !lexer.take("end")) {
    return null;
  }
  lexer.take("readonly");
  if (!lexer.take("put")) {
    return null;
  }
  lexer.take("noaccess");
  const stackWordsUnshadowed = OTHER_SUBR_STACK_WORDS.every(
    word => !glyphs.has(word)
  );
  return lexer.take(
    "put",
    "dup",
    "/FontName",
    "get",
    "exch",
    "definefont",
    "pop",
    "mark",
    "currentfile",
    "closefile"
  ) && lexer.read() === null
    ? {
        glyphs,
        subrs: subrs ?? new Map(),
        lenIV,
        blueShift,
        otherSubrsCount: otherSubrs?.count ?? null,
        otherSubrsHintReplacement:
          standardOperators && (otherSubrs?.hintReplacement ?? false),
        otherSubrsFlex: standardOperators ? (otherSubrs?.flex ?? null) : null,
        otherSubrsCounterControl:
          standardOperators &&
          !!otherSubrs?.counterControl &&
          languageGroup === "1" &&
          rndStemUp === "false",
        otherSubrsIdentity: otherSubrs?.identity ?? new Set(),
        otherSubrsStackReturns:
          (stackWordsUnshadowed && otherSubrs?.stackReturns) || new Map(),
      }
    : null;
}

// Verify the original PDF FontFile segments and collect the complete named
// definitions. The CharString values are views of the original inner
// ciphertext, bounded and nonempty after lenIV.
function readPdfAType1Program(bytes, length1, length2, length3) {
  if (
    !Number.isInteger(length1) ||
    !Number.isInteger(length2) ||
    !Number.isInteger(length3) ||
    length1 <= 0 ||
    length2 <= 4 ||
    length2 > MAX_TYPE1_EEXEC ||
    length3 < 0 ||
    length3 > MAX_TYPE1_TRAILER ||
    length1 + length2 + length3 !== bytes.length
  ) {
    return null;
  }
  const header = readType1Header(bytes, length1, /* requireFontName = */ true);
  if (!header) {
    return null;
  }
  if (length3) {
    const trailer = bytesToString(bytes.subarray(length1 + length2));
    const match =
      /^([0\0\t\n\f\r ]*)[\0\t\n\f\r ]cleartomark[\0\t\n\f\r ]*$/.exec(trailer);
    if (!match || match[1].replaceAll(/[\0\t\n\f\r ]/g, "").length !== 512) {
      return null;
    }
  }
  const encrypted = bytes.subarray(length1, length1 + length2);
  // ISO 32000-1 permits the binary eexec segment in a PDF FontFile.
  // Adobe's Type 1 format distinguishes it from ASCII hexadecimal by these
  // first four ciphertext bytes, before the self-contained lexer runs.
  const firstBytes = bytesToString(encrypted.subarray(0, 4));
  if (PS_SPACE.test(firstBytes[0]) || /^[\da-f]{4}$/i.test(firstBytes)) {
    return null;
  }
  const decoded = decryptType1Eexec(encrypted);
  const { standardOperators, ...metadata } = header;
  const program = readType1Private(
    type1Lexer(bytesToString(decoded), decoded),
    standardOperators
  );
  return program && { ...metadata, ...program };
}

function readPdfAType1Glyphs(bytes, length1, length2, length3) {
  const program = readPdfAType1Program(bytes, length1, length2, length3);
  return program && new Set(program.glyphs.keys());
}

// Adobe Type 1 Font Format §6.4 specifies a displacement vector for
// hsbw and sbw. A simple PDF font records its horizontal component in
// thousandths of text space. Bearings and matrix translation affect the
// origin, never the displacement. Use only a verified CharString result.
function pdfAType1Width(
  { fontMatrix, metricsOverride },
  { metrics, metricBounds }
) {
  if (!fontMatrix || metricsOverride) {
    return null;
  }
  const [a, b, c, d] = fontMatrix;
  const determinant = a * d - b * c;
  if (
    !Number.isFinite(determinant) ||
    determinant === 0 ||
    metricBounds.wx[0] !== metricBounds.wx[1] ||
    metricBounds.wy[0] !== metricBounds.wy[1]
  ) {
    return null;
  }
  // Only horizontal advances can be corroborated by the single value
  // in a simple font's Widths array (ISO 32000-1, Tables 111 and 112).
  if (1000 * b * metrics.wx + 1000 * d * metrics.wy !== 0) {
    return null;
  }
  const width = 1000 * a * metrics.wx + 1000 * c * metrics.wy;
  return Number.isFinite(width) ? width : null;
}

function readCffIndex(bytes, view, offset) {
  const count = view.getUint16(offset);
  if (!count) {
    return { count, end: offset + 2 };
  }
  const width = bytes[offset + 2];
  const data = offset + 3 + (count + 1) * width;
  if (!(width >= 1 && width <= 4 && data <= bytes.length)) {
    return null;
  }
  const offsets = new Uint32Array(count + 1);
  let at = offset + 3;
  let nonEmpty = true;
  for (let i = 0; i <= count; i++) {
    let value = 0;
    for (let j = 0; j < width; j++) {
      value = value * 256 + bytes[at++];
    }
    if (!i ? value !== 1 : value < offsets[i - 1]) {
      return null;
    }
    if (i && value === offsets[i - 1]) {
      nonEmpty = false;
    }
    offsets[i] = value;
  }
  const end = data + offsets[count] - 1;
  return end <= bytes.length
    ? {
        count,
        end,
        nonEmpty,
        get: index =>
          bytes.subarray(
            data + offsets[index] - 1,
            data + offsets[index + 1] - 1
          ),
      }
    : null;
}

function readCffTopDict(dict) {
  const operators = new Map();
  const view = new DataView(dict.buffer, dict.byteOffset, dict.length);
  let operands = [];
  let at = 0;
  while (at < dict.length) {
    let value = dict[at++];
    if (value <= 21) {
      if (value === 12) {
        if (at === dict.length) {
          return null;
        }
        value = 0x0c00 + dict[at++];
      }
      if (operators.has(value)) {
        return null;
      }
      operators.set(value, operands);
      operands = [];
      continue;
    }
    if (value === 28) {
      value = view.getInt16(at);
      at += 2;
    } else if (value === 29) {
      value = view.getInt32(at);
      at += 4;
    } else if (value === 30) {
      let terminated = false;
      while (at < dict.length && !terminated) {
        const nibbles = dict[at++];
        const high = nibbles >> 4;
        const low = nibbles & 15;
        if (high === 13 || (high !== 15 && low === 13)) {
          return null;
        }
        terminated = high === 15 || low === 15;
      }
      if (!terminated) {
        return null;
      }
      value = NaN; // A real operand cannot be a byte offset or a count.
    } else if (value >= 32 && value <= 246) {
      value -= 139;
    } else if (value >= 247 && value <= 254 && at < dict.length) {
      value =
        value < 251
          ? (value - 247) * 256 + dict[at++] + 108
          : -(value - 251) * 256 - dict[at++] - 108;
    } else {
      return null;
    }
    if (operands.length >= 48) {
      return null;
    }
    operands.push(value);
  }
  return operands.length ? null : operators;
}

function readCffCharset(bytes, view, offset, count, stringIndex) {
  if (offset <= 2) {
    const charset = [ISOAdobeCharset, ExpertCharset, ExpertSubsetCharset][
      offset
    ];
    return count <= charset.length ? { glyphs: charset.slice(0, count) } : null;
  }
  // CFF §18. In a CID-keyed charset the values are CIDs instead of
  // string IDs. GID 0 is implicit in both kinds of charset.
  const glyphs = [stringIndex ? ".notdef" : 0];
  const names = new Set(glyphs);
  let at = offset;
  const format = bytes[at++];
  if (format !== 0 && format !== 1 && format !== 2) {
    return null;
  }
  while (glyphs.length < count) {
    const first = view.getUint16(at);
    at += 2;
    let extra = 0;
    if (format === 1) {
      extra = view.getUint8(at++);
    } else if (format === 2) {
      extra = view.getUint16(at);
      at += 2;
    }
    if (glyphs.length + extra >= count || first + extra > 0xffff) {
      return null;
    }
    for (let sid = first; sid <= first + extra; sid++) {
      const name = stringIndex ? cffGlyphName(sid, stringIndex) : sid;
      if (!name || names.has(name)) {
        return null;
      }
      glyphs.push(name);
      names.add(name);
    }
  }
  return { glyphs, end: at };
}

function cffGlyphName(sid, stringIndex) {
  if (sid < CFFStandardStrings.length) {
    return CFFStandardStrings[sid];
  }
  const custom = sid - CFFStandardStrings.length;
  if (custom >= stringIndex.count) {
    return null;
  }
  const bytes = stringIndex.get(custom);
  const name = bytes.length <= 127 && bytesToString(bytes);
  return name && GLYPH_NAME.test(name) ? name : null;
}

function readCffEncoding(bytes, view, offset, glyphs, stringIndex) {
  const names = new Array(256).fill(".notdef");
  const glyphNames = new Set(glyphs);
  if (offset <= 1) {
    const predefined = offset ? ExpertEncoding : StandardEncoding;
    for (let code = 0; code < names.length; code++) {
      const name = predefined[code];
      if (glyphNames.has(name)) {
        names[code] = name;
      }
    }
    return { names };
  }
  let at = offset;
  const format = view.getUint8(at++);
  const encoding = format & 0x7f;
  if (encoding !== 0 && encoding !== 1) {
    return null;
  }
  const count = view.getUint8(at++);
  let gid = 1;
  for (let i = 0; i < count; i++) {
    const first = view.getUint8(at++);
    const last = first + (encoding === 1 ? view.getUint8(at++) : 0);
    if (last >= 256 || gid + last - first >= glyphs.length) {
      return null;
    }
    for (let code = first; code <= last; code++) {
      if (names[code] !== ".notdef") {
        return null;
      }
      names[code] = glyphs[gid++];
    }
  }
  if (format & 0x80) {
    const supplements = view.getUint8(at++);
    for (let i = 0; i < supplements; i++) {
      const code = view.getUint8(at++);
      const name = cffGlyphName(view.getUint16(at), stringIndex);
      at += 2;
      if (
        !glyphNames.has(name) ||
        name === ".notdef" ||
        names[code] !== ".notdef"
      ) {
        return null;
      }
      names[code] = name;
    }
  }
  return { names, end: at };
}

function readType1CProgram(bytes, cidKeyed = false) {
  const headerSize = bytes[2];
  if (
    bytes[0] !== 1 ||
    bytes[1] !== 0 ||
    !(headerSize >= 4 && headerSize < bytes.length) ||
    !(bytes[3] >= 1 && bytes[3] <= 4)
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const nameIndex = readCffIndex(bytes, view, headerSize);
  if (nameIndex?.count !== 1 || !nameIndex.nonEmpty) {
    return null;
  }
  const dictIndex = readCffIndex(bytes, view, nameIndex.end);
  if (dictIndex?.count !== 1 || !dictIndex.nonEmpty) {
    return null;
  }
  const stringIndex = readCffIndex(bytes, view, dictIndex.end);
  const subrIndex = stringIndex && readCffIndex(bytes, view, stringIndex.end);
  const dict = readCffTopDict(dictIndex.get(0));
  if (
    !subrIndex ||
    !dict ||
    dict.has(0x0c1e) !== cidKeyed ||
    dict.has(0x0c14) ||
    dict.has(0x0c15)
  ) {
    // Never interpret a CID-keyed font as a native Type 1 encoding.
    return null;
  }
  function offset(op, builtin, fallback) {
    const operands = dict.get(op);
    if (!operands) {
      return fallback;
    }
    const [value] = operands;
    return operands.length === 1 &&
      Number.isInteger(value) &&
      ((value >= 0 && value <= builtin) ||
        (value >= subrIndex.end && value < bytes.length))
      ? value
      : null;
  }
  const charsetOffset = cidKeyed ? offset(15, -1, null) : offset(15, 2, 0);
  const encodingOffset = offset(16, 1, 0);
  const charStringsOffset = offset(17, -1, null);
  if (
    charsetOffset === null ||
    encodingOffset === null ||
    charStringsOffset === null
  ) {
    return null;
  }
  const charStrings = readCffIndex(bytes, view, charStringsOffset);
  if (!charStrings?.nonEmpty) {
    return null;
  }
  const charset = readCffCharset(
    bytes,
    view,
    charsetOffset,
    charStrings.count,
    cidKeyed ? null : stringIndex
  );
  if (!charset) {
    return null;
  }
  const ranges = [[charStringsOffset, charStrings.end]];
  if (charset.end !== undefined) {
    ranges.push([charsetOffset, charset.end]);
  }
  let encoding;
  if (cidKeyed) {
    // Read the original CID inventory only. Glyph programs and metrics
    // require a separate interpretation of the font dictionaries.
    const ros = dict.get(0x0c1e);
    const fdArray = offset(0x0c24, -1, null);
    const fdSelect = offset(0x0c25, -1, null);
    if (
      ros.length !== 3 ||
      !ros.every(value => Number.isInteger(value) && value >= 0) ||
      ros[0] >= CFFStandardStrings.length + stringIndex.count ||
      ros[1] >= CFFStandardStrings.length + stringIndex.count ||
      dict.has(16) ||
      fdArray === null ||
      fdSelect === null
    ) {
      return null;
    }
    const fonts = readCffIndex(bytes, view, fdArray);
    if (!fonts?.nonEmpty || fonts.count > 256) {
      return null;
    }
    let at = fdSelect;
    const format = bytes[at++];
    if (format === 0) {
      for (let i = 0; i < charStrings.count; i++) {
        if (view.getUint8(at++) >= fonts.count) {
          return null;
        }
      }
    } else if (format === 3) {
      const count = view.getUint16(at);
      at += 2;
      if (!count || count > charStrings.count || view.getUint16(at) !== 0) {
        return null;
      }
      for (let i = 0; i < count; i++, at += 3) {
        if (
          view.getUint8(at + 2) >= fonts.count ||
          view.getUint16(at) >= view.getUint16(at + 3)
        ) {
          return null;
        }
      }
      if (view.getUint16(at) !== charStrings.count) {
        return null;
      }
      at += 2;
    } else {
      return null;
    }
    ranges.push([fdArray, fonts.end], [fdSelect, at]);
  } else {
    encoding = readCffEncoding(
      bytes,
      view,
      encodingOffset,
      charset.glyphs,
      stringIndex
    );
    if (!encoding) {
      return null;
    }
    if (encoding.end !== undefined) {
      ranges.push([encodingOffset, encoding.end]);
    }
  }
  const privateDict = dict.get(18);
  if (privateDict) {
    const [size, start] = privateDict;
    if (
      privateDict.length !== 2 ||
      !Number.isInteger(size) ||
      size < 0 ||
      !Number.isInteger(start) ||
      start < subrIndex.end ||
      start + size > bytes.length
    ) {
      return null;
    }
    if (size) {
      ranges.push([start, start + size]);
    }
  }
  ranges.sort((first, second) => first[0] - second[0]);
  return ranges.some(([start], i) => i > 0 && start < ranges[i - 1][1])
    ? null
    : { encoding: encoding?.names, glyphs: charset.glyphs };
}

function openTypeCff(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (view.getUint32(0) !== 0x4f54544f) {
    return null;
  }
  const count = view.getUint16(4);
  const directoryEnd = 12 + count * 16;
  if (!count || count > 256 || directoryEnd > bytes.length) {
    return null;
  }
  const tables = new Map();
  const ranges = [];
  for (let record = 12; record < directoryEnd; record += 16) {
    const tag = view.getUint32(record);
    const start = view.getUint32(record + 8);
    const size = view.getUint32(record + 12);
    if (
      tables.has(tag) ||
      start < directoryEnd ||
      start % 4 ||
      start + size > bytes.length
    ) {
      return null;
    }
    const end = start + size;
    tables.set(tag, { start, end });
    if (size) {
      ranges.push({ start, end });
    }
  }
  ranges.sort((first, second) => first.start - second.start);
  if (ranges.some(({ start }, i) => i > 0 && start < ranges[i - 1].end)) {
    return null;
  }
  const cff = tables.get(0x43464620); // CFF
  const cmap = tables.get(0x636d6170);
  if (
    !cff ||
    !cmap ||
    cmap.end - cmap.start < 4 ||
    view.getUint16(cmap.start) !== 0
  ) {
    return null;
  }
  const cmapRecords = view.getUint16(cmap.start + 2);
  return cmapRecords > 0 && 4 + cmapRecords * 8 <= cmap.end - cmap.start
    ? bytes.subarray(cff.start, cff.end)
    : null;
}

function readPdfACffProgram(bytes, format, cidKeyed = false) {
  try {
    if (format === (cidKeyed ? "CIDFontType0C" : "Type1C")) {
      return readType1CProgram(bytes, cidKeyed);
    }
    if (format === "OpenType") {
      const cff = openTypeCff(bytes);
      return cff && readType1CProgram(cff, cidKeyed);
    }
    return null;
  } catch (error) {
    // DataView rejects truncated byte ranges. Leave the encoding open.
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

function readPdfAType1Encoding(bytes, format, length1) {
  if (format === "Type1") {
    return readType1Header(bytes, length1)?.encoding ?? null;
  }
  return readPdfACffProgram(bytes, format)?.encoding ?? null;
}

export {
  pdfAType1Width,
  readPdfACffProgram,
  readPdfAType1Encoding,
  readPdfAType1Glyphs,
  readPdfAType1Program,
};
