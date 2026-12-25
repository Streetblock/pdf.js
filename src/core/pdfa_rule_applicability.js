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

// Existence is independent of conformance. One verified occurrence proves
// applicability even if another branch is unreadable. Absence requires a
// complete search. Never convert detection into a successful validation.
class PdfARuleApplicability {
  constructor(ids, absentDetail) {
    this.ids = ids;
    this.absentDetail = absentDetail;
    this.occurrence = null;
    this.incomplete = null;
  }

  present(location, detail) {
    this.occurrence ??= { location, detail };
  }

  unknown(location, detail) {
    this.incomplete ??= { location, detail };
  }

  checks() {
    const evidence = this.occurrence ?? this.incomplete;
    let applicability = "not-applicable";
    if (this.occurrence) {
      applicability = "applicable";
    } else if (this.incomplete) {
      applicability = "unknown";
    }
    return this.ids.map(id => ({
      id,
      applicability,
      status: evidence ? "unknown" : "not-applicable",
      location: evidence?.location ?? "",
      detail: evidence?.detail ?? this.absentDetail,
    }));
  }
}

export { PdfARuleApplicability };
