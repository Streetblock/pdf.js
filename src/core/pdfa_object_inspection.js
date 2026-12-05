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

import { CIRCULAR_REF, Dict, isName, Name, Ref } from "./primitives.js";
import { BaseStream } from "./base_stream.js";
import { MissingDataException } from "./core_utils.js";
import { NullStream } from "./stream.js";

const UNREADABLE = Symbol("unreadable");
const MAX_DEPTH = 64;
const MAX_VISITS = 32_768;
const MAX_XREF_SLOTS = 262_144;
const MAX_PACKET_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_PACKET_BYTES = 8 * 1024 * 1024;
const MAX_PACKETS = 64;
const LOSSLESS_FILTERS = new Set([
  "ASCII85Decode",
  "ASCIIHexDecode",
  "FlateDecode",
  "LZWDecode",
  "RunLengthDecode",
]);

function resolve(xref, raw) {
  if (!(raw instanceof Ref)) {
    return raw === CIRCULAR_REF ? UNREADABLE : raw;
  }
  try {
    const entry = xref.getEntry(raw.num);
    if (!entry || (entry.uncompressed ? entry.gen : 0) !== raw.gen) {
      return UNREADABLE;
    }
    const value = xref.fetch(raw);
    return value === undefined || value === CIRCULAR_REF ? UNREADABLE : value;
  } catch (error) {
    if (error instanceof MissingDataException) {
      throw error;
    }
    return UNREADABLE;
  }
}

function readPdfAStreamBytes(xref, stream, limit) {
  const dict = stream.dict;
  // PDF.js can return undecoded bytes for unrecognized filters and substitutes
  // NullStream for certain errors. An external stream has no local packet.
  if (stream instanceof NullStream || dict.has("F") || limit <= 0) {
    return null;
  }
  const filter = resolve(xref, dict.getRaw("Filter"));
  if (filter !== null && filter !== undefined) {
    const filters = Array.isArray(filter) ? filter : [filter];
    if (
      filters.length > 8 ||
      filters.some(raw => {
        const name = resolve(xref, raw);
        return !(name instanceof Name) || !LOSSLESS_FILTERS.has(name.name);
      })
    ) {
      return null;
    }
  }
  const position = stream.pos;
  try {
    stream.reset();
    const bytes = stream.getBytes(limit + 1);
    return bytes.length <= limit ? bytes.slice() : null;
  } catch (error) {
    if (error instanceof MissingDataException) {
      throw error;
    }
    return null;
  } finally {
    stream.pos = position;
  }
}

function inspectPdfAMetadata(xref, trusted) {
  const packets = [];
  let complete = trusted && !xref.encrypt;
  if (!complete) {
    return { packets, complete };
  }
  const seen = new Set(),
    metadataSeen = new Set();
  let visits = 0,
    bytesRead = 0;

  function inspectPacket(stream, ref, path) {
    const identity = ref || stream;
    if (metadataSeen.has(identity)) {
      return;
    }
    metadataSeen.add(identity);
    const type = resolve(xref, stream.dict.getRaw("Type"));
    const subtype = resolve(xref, stream.dict.getRaw("Subtype"));
    if (type === UNREADABLE || subtype === UNREADABLE) {
      complete = false;
      return;
    }
    if (!isName(type, "Metadata") || !isName(subtype, "XML")) {
      return;
    }
    const limit = Math.min(
      MAX_PACKET_BYTES,
      MAX_TOTAL_PACKET_BYTES - bytesRead
    );
    const bytes =
      metadataSeen.size <= MAX_PACKETS &&
      readPdfAStreamBytes(xref, stream, limit);
    // Failed or oversized streams can still use the full decode allowance.
    bytesRead += bytes ? bytes.length : limit;
    if (bytes) {
      packets.push({ path, bytes });
    } else {
      complete = false;
    }
  }

  function visit(raw, path, depth, metadata = false) {
    if (visits >= MAX_VISITS || depth > MAX_DEPTH) {
      complete = false;
      return;
    }
    visits++;
    const ref = raw instanceof Ref ? raw : null;
    if (ref && seen.has(ref) && (!metadata || metadataSeen.has(ref))) {
      return;
    }
    const value = resolve(xref, raw);
    if (value === UNREADABLE) {
      complete = false;
      return;
    }
    if (metadata && value instanceof BaseStream && value.dict instanceof Dict) {
      const location = ref ? `${path} (${ref.num} ${ref.gen} R)` : path;
      inspectPacket(value, ref, location);
    }
    const object = value instanceof BaseStream ? value.dict : value;
    if (
      (!Array.isArray(object) && !(object instanceof Dict)) ||
      seen.has(ref || object)
    ) {
      return;
    }
    seen.add(ref || object);
    const objectPath =
      ref && depth > 0 ? `Objekt ${ref.num} ${ref.gen} R` : path;
    const entries = Array.isArray(object)
      ? object.entries()
      : object.getRawEntries();
    for (const [key, entry] of entries) {
      if (visits >= MAX_VISITS) {
        complete = false;
        break;
      }
      const part =
        typeof key === "string" ? `/${key.slice(0, 64)}` : `[${key}]`;
      visit(entry, objectPath + part, depth + 1, key === "Metadata");
    }
  }

  visit(xref.trailer.getRaw("Root"), "/Root", 0);
  visit(xref.trailer.getRaw("Info"), "/Info", 0);
  return { packets, complete };
}

function inspectPdfAOptionalContentGroups(xref) {
  const refs = new Set();
  const inventory = xref.getActiveObjectRefsForInspection(
    MAX_XREF_SLOTS,
    MAX_VISITS
  );
  let { complete } = inventory;
  for (const ref of inventory.refs) {
    const object = resolve(xref, ref);
    if (object === UNREADABLE) {
      complete = false;
    } else if (object instanceof Dict) {
      const type = resolve(xref, object.getRaw("Type"));
      if (type === UNREADABLE) {
        complete = false;
      } else if (isName(type, "OCG")) {
        refs.add(ref.toString());
      }
    }
  }
  return { refs, complete };
}

export {
  inspectPdfAMetadata,
  inspectPdfAOptionalContentGroups,
  readPdfAStreamBytes,
  resolve as resolvePdfAObject,
  UNREADABLE as UNREADABLE_PDF_A_OBJECT,
};
