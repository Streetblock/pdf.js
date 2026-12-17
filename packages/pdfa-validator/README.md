# Streetblock PDF/A validator

This private ESM package contains the first independent check extracted from
the Streetblock PDF.js worker. It currently inspects **scalar Type 4 calculator
programs** used as soft-mask transfer functions. A future document validator
will also need a PDF parser, profile rules and a report. This check alone
cannot establish PDF/A conformance.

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

Run `node --test test/calculator.test.mjs` from this directory. No PDF.js build
or dependency installation is needed.
