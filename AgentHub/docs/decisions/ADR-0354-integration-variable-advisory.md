# ADR-0354 — Undeclared-variable advisory for native integrations

Status: accepted implementation intent for HUB-354; source review and ordinary
delivery remain separate evidence.

## Decision

Ordinary TaskLifecycleService Test and Await return `integrationAdvisory` to the
executor and persist that exact bounded object in the existing lifecycle outcome
`evidence.response`. Composition injects the diagnostic adapter; application has
no filesystem/process/parser dependency. It runs only after a proved successful
dev merge or inside the prepared Await acceptance callback, before terminal CAS.
Runtime composition and the existing source cutover/reconciliation entrypoints
inject the same port; an embedders' uninjected lifecycle has no diagnostic I/O.
The existing leases and terminal guards run after diagnostics. Native UNKNOWN
recovery enters the same ordinary owner; committed outcome readback keeps its
original advisory. No release validation hook or second receipt owner is added.

The adapter compares the native owner's exact before and after commit trees.
Integrate uses dev before the original effect. Accept uses the previous
PreRelease ref from the promotion journal, including rebuilds. The first
preparation compares with the selected published target. A proved no-op uses the
same commit on both sides. Missing comparison authority is reported as unavailable.

Raw Git plumbing selects regular `.js`, `.mjs`, and `.cjs` destinations whose
blob changed. New files have an empty baseline. Removed files, identical blobs
and mode-only changes cannot introduce an unresolved use. Git detects renames
across extensions before the destination filter. Hunk reads use only admitted
pairs, with literal path batches for edits and exact blob diffs for renamed
files. A failed batch leaves its pairs unverified. The adapter parses each selected blob
in full so deleting a declaration can expose a reference on an untouched line.
Git hunk coordinates identify unchanged lines before text-based matching. An
unchanged use that previously resolved still warns if its binding was lost, even
if a deleted line in a different scope had the same text. For unaligned lines,
matching uses text and position before subtracting remaining occurrences of the
same name conservatively.
Equally many removed and added references of the same name on edited lines may
be indistinguishable. A file with either side incomplete contributes no warning.
Espree 10.4.0 and ESLint Scope 8.4.0 analyze lexical references in
a disposable worker. Globals 16.4.0 supplies a fixed ECMAScript/Node/browser/worker
union. No analyzed code, imported module, project configuration or plugin runs.
The parser uses module syntax for `.mjs` and CommonJS syntax for `.cjs`. For
`.js` it tries module syntax first and then CommonJS on a parse failure. This
allows top-level CommonJS returns while staying independent of package settings.
Safe `typeof missing` feature detection is ignored. Custom globals, cross-script
bindings and dynamic evaluation cannot be proved by this analysis; a warning is
not a verdict to restore code. JSX/TypeScript and newer unsupported syntax are
not silently accepted as checked JavaScript.

The executor receives identifier, relative file, one-based line/column, exact
composition commit/tree, Task/original operation/stage, and advice to inspect the
source Task and coordinate deletion/rename with its owner. There is no automatic
message, code restoration, ACK, Blocked transition or release gate. Warnings and
diagnostic failures preserve the integration result and all acceptance fences.

## Bounds and privacy

Per composition: at most 4096 changed files, 32 MiB total across both sides and
2 MiB per blob. Each raw Git command has a 5-second diagnostic bound. Parsing
and comparison have 30 seconds in a 256-MiB worker. The 65-second budget per
composition also covers five Git reads and one 5-second window for the bounded
hunk batches. At most eight
compositions, 32 references and 16 diagnostic issue
entries are returned, with truthful totals/omissions. Unsupported, oversize or
unreadable data yields partial/unavailable coverage, never a clean bill of health.
The parser checkpoints each 16 processed pairs. Interruption retains proved
comparisons and marks the unprocessed remainder omitted. Warning totals cover
only successful comparisons. No timer forces acceptance.
The lifecycle adapter also limits the complete diagnostic to 24000 UTF-8 bytes;
an oversized or unserializable diagnostic is explicitly unavailable.
Worker termination is awaited; raw Git subprocess callbacks drain process close.
These are diagnostic limits, not new acceptance policy. Only requested variable
names/relative locations and fixed issue codes are emitted: no source snippets,
parser/Git error messages, values, absolute paths or secrets.

## Evidence

`node --test tests/infrastructure/filesystem/integration-variable-advisory.test.mjs tests/application/integration-variable-advisory.test.mjs`

The native merge fixture deletes a declaration far from a separately changed use;
the final tree warns even when dirty checkout bytes are repaired. Maintained tests
cover lexical/import/global handling, correct rename, bounded/private failures,
Test/Await success with warnings and unavailable diagnostics, canonical SQLite
outcome/reopen, and preservation of the original integration error. This is source
evidence, not an installed runtime or current release acceptance claim.

The native case in `tests/application/task-await-prerelease-integration.test.mjs`
checks the advisory in successful Integrate and Accept outcomes and their
canonical SQLite receipts on a private synthetic repository.
