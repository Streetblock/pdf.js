# Streetblock PDF/A validator

This private ESM package inspects scalar Type 4 calculator programs used as
soft-mask transfer functions and JPEG 2000 images in JP2 containers. Each
function returns a finding about the supplied bytes. A document-level PDF/A
decision also requires a PDF parser, profile rules and a report.

The package runs locally in Node, browsers and web workers. Copy the package
directory or import its entry point directly. It has no runtime dependencies.

```js
import { inspectCalculator } from "./index.js";

const bytes = new TextEncoder().encode("{ dup mul }");
const finding = inspectCalculator(bytes, [0, 1]);
console.log(finding.status, finding.detail);
```

## Calculator API v1

Pass the decoded `Uint8Array` view of the calculator body, including braces,
and an ordered pair of finite numbers for the input domain. The function is
synchronous and leaves both inputs untouched. Each call has its own limits
for bytes, tokens, nesting, stack depth, branches and operations. It analyzes
the program without generating executable code.

The return value has a stable `status` and an explanatory `detail` string.
Use the status for decisions.

| Status    | Meaning                                                                                    |
| --------- | ------------------------------------------------------------------------------------------ |
| `pass`    | All inspected paths produce one finite numeric value.                                      |
| `fail`    | A definite violation was found, such as a forbidden token or a certain stack underflow.    |
| `unknown` | The available domain, supported operations or analysis budget do not establish the result. |

The caller resolves PDF objects, validates stream type, Domain and Range,
applies decoding limits and associates the finding with a rule and location.
The package does not access the DOM, PDF.js objects, invoices or files.

## JPEG 2000 API v1

Pass the original JP2 file as a `Uint8Array` view after removing any outer
filters. Both checks are synchronous, read only the supplied view and leave
the bytes intact. The input limit is 4 MiB. Raw codestreams without a JP2
wrapper, unsupported JPX extensions and exhausted inspection budgets can
return `unknown`.

```js
import { inspectJpxAlpha, inspectJpxCodestream } from "./index.js";

const alpha = inspectJpxAlpha(jp2Bytes, 1);
const stream = inspectJpxCodestream(jp2Bytes);
```

- `inspectJpxAlpha(bytes, mode)` checks the header and channel definitions
  for the supplied `SMaskInData` mode (0 ignores opacity, 1 uses opacity,
  2 uses premultiplied opacity). In addition to `status` and `detail`, it
  returns `transparent` as `true`, `false` or `null` for inconclusive evidence.
- `inspectJpxCodestream(bytes)` checks the first contained codestream, including
  marker segments, tile-part boundaries and the final EOC marker. Once the
  wrapper is resolved, `counts` records header segments, tile parts, tiles and
  open-ended tile parts. A damaged codestream can have a valid alpha header.

Neither check decodes image packets or verifies rendered pixels. The caller
handles PDF filters, document-wide limits, object reuse, rule IDs and locations.

## Tests

Run `node --test test/*.test.mjs` from this directory. No PDF.js build or
dependency installation is needed.
