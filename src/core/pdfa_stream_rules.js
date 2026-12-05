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

import { Dict, isName, Name } from "./primitives.js";

const EXTERNAL_FILE_RULE = "6.1.7.1-3";
const FILTER_RULE = "6.1.7.2-1";
const MAX_FILTERS = 256;
const EXTERNAL_KEYS = ["F", "FFilter", "FDecodeParms"];

// ISO 32000-1 Table 6, with the PDF/A restrictions on LZWDecode and Crypt.
// The abbreviated names for inline images do not apply to ordinary streams.
const ALLOWED_FILTERS = new Set([
  "ASCIIHexDecode",
  "ASCII85Decode",
  "FlateDecode",
  "RunLengthDecode",
  "CCITTFaxDecode",
  "JBIG2Decode",
  "DCTDecode",
  "JPXDecode",
]);

function inspectExternalKeys(dict, resolve, unreadable) {
  const id = EXTERNAL_FILE_RULE;
  let unresolved;
  for (const key of EXTERNAL_KEYS) {
    const value = resolve(dict.getRaw(key));
    if (value === unreadable) {
      unresolved ??= key;
    } else if (value !== undefined && value !== null) {
      return {
        id,
        status: "fail",
        detail: `PDF/A-3 prohibits /${key} in a stream dictionary.`,
      };
    }
  }
  // ISO 32000-1 7.3.9 makes a null dictionary value equivalent to omission.
  if (unresolved) {
    return {
      id,
      status: "unknown",
      detail: `Stream dictionary /${unresolved} could not be resolved.`,
    };
  }
  return { id, status: "pass", detail: "No external stream entries found." };
}

function filterFinding(status, detail) {
  return { id: FILTER_RULE, status, detail };
}

function inspectCrypt(rawParams, index, count, resolve, unreadable) {
  let params = resolve(rawParams);
  if (count > 1 && Array.isArray(params)) {
    if (params.length !== count) {
      return filterFinding(
        "fail",
        "The /DecodeParms array must align with the /Filter array for /Crypt."
      );
    }
    params = resolve(params[index]);
  } else if (count > 1 && params instanceof Dict) {
    return filterFinding(
      "fail",
      "A filter chain with /Crypt requires aligned /DecodeParms entries."
    );
  }
  if (params === unreadable) {
    return filterFinding(
      "unknown",
      "The /Crypt parameters could not be resolved."
    );
  }
  if (params === undefined || params === null) {
    return null;
  }
  if (!(params instanceof Dict)) {
    return filterFinding("fail", "The /Crypt parameters must be a dictionary.");
  }
  const name = resolve(params.getRaw("Name"));
  if (name === unreadable) {
    return filterFinding(
      "unknown",
      "The /Crypt parameter /Name could not be resolved."
    );
  }
  // An omitted /Name has the default value /Identity (ISO 32000-1, Table 14).
  if (name === undefined || name === null || isName(name, "Identity")) {
    return null;
  }
  return filterFinding(
    "fail",
    "PDF/A-3 requires /Identity for the /Crypt filter."
  );
}

function inspectFilterChain(dict, resolve, unreadable) {
  const value = resolve(dict.getRaw("Filter"));
  if (value === unreadable) {
    return filterFinding("unknown", "The /Filter entry could not be resolved.");
  }
  if (value === undefined || value === null) {
    return filterFinding("pass", "No stream filters found.");
  }
  const filters = Array.isArray(value) ? value : [value];
  let open;
  for (let i = 0; i < Math.min(filters.length, MAX_FILTERS); i++) {
    const filter = resolve(filters[i]);
    if (filter === unreadable) {
      open ??= filterFinding(
        "unknown",
        `Filter ${i + 1} could not be resolved.`
      );
    } else if (!(filter instanceof Name)) {
      return filterFinding("fail", `Filter ${i + 1} must be a PDF name.`);
    } else if (filter.name === "Crypt") {
      const finding = inspectCrypt(
        dict.getRaw("DecodeParms"),
        i,
        filters.length,
        resolve,
        unreadable
      );
      if (finding?.status === "fail") {
        return finding;
      }
      open ??= finding;
    } else if (!ALLOWED_FILTERS.has(filter.name)) {
      return filterFinding(
        "fail",
        `Stream filter /${filter.name.slice(0, 127)} is not permitted in PDF/A-3.`
      );
    }
  }
  if (filters.length > MAX_FILTERS) {
    open ??= filterFinding(
      "unknown",
      "The stream filter inspection limit was exceeded."
    );
  }
  return open ?? filterFinding("pass", "Stream filters checked.");
}

function inspectPdfAStreamFilters(dict, resolve, unreadable) {
  return [
    inspectExternalKeys(dict, resolve, unreadable),
    inspectFilterChain(dict, resolve, unreadable),
  ];
}

export { inspectPdfAStreamFilters };
