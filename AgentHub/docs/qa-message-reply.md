# Message Reply QA

## PR #23 review 6311481186 follow-up

A second corrective regression captures the source through actual focused
history plus the existing browser user-message normalization, then reads the
same source through actual annotationSource and both production send fences.
The source itself carries .txt, nested selected quote/Reply, or exact stored/
receipt display metadata. All valid visible bodies pass; mutation of the actual
winning body under unchanged IDs refuses with zero command effects. A foreign
display identity cannot override source text. This is distinct from attaching
a file to the new reply and closes the initial raw-retained-body proof gap.

Checked against exact PR `385cfd7e0bea92e462b9a544070fa49bc71adfd7`.
The ordinary Task merge preserves the prior result and exactly reproduces the
PR tree before this correction. No rolling integration branch is imported.

- Real Desktop `.txt` admission, receipt reload and same-ID retry, queue prepare,
  release/rollback, second prepare and cold Codex history preserve Reply and
  selected quotes separately and together, including the original attachment.
  Frozen GitHub main `93983e8585a2faee8fc4555f1f26326b8310d11f` provides the
  selected-quote positive control through the same real owner chain.
- A historical user source retains its client alias and complete provider locator.
  The actual exact-turn client handler and history projection verify user/agent
  navigation, mismatch/ambiguity refusal, body proof and late-navigation fences.
- The actual action-row and composer Send functions run under Node/VM. Pending
  and rejected sources expose no Reply; stale captures have no send/upload/queue
  intent or draft clear. Edits/cancel/scope generations fence asynchronous proof.
  The transport command gate repeats source proof after preparation and preserves
  frozen unknown retry semantics. These are executable owner tests, not literal
  source assertions or rendered-browser tests.

Supported surfaces: shared Web, VS Code/WebView and Mobile controllers and
transport paths; logical Web1280, WV390/520 and Mobile320/390/430 labels denote
layout-free owner models. No GUI/headless browser, painted geometry, installed
host, native keyboard/touch or manual screen reader validation is claimed.
Unrelated inherited failures are recorded separately against frozen exact PR.
Artifacts live outside the checkout under `message-reply-pr23-v1` for this Task.

Source base: native source projection 84105ee1a31bb8c8016d84701706cb474634f11e
of published 2.5.1 def68d2a097fa5a9b02243727775a0f84519059c.
Native rebase dialogs-message-reply-rebase-20261209-01 succeeded; dependencies
were ensured by dialogs-message-reply-claim-published-20261209-01.

## Focused non-GUI commands

Run from AgentHub:

```powershell
node --test tests/public/message-reply.test.mjs tests/domain/response-annotation-source.test.mjs tests/public/message-disclosure.test.mjs tests/public/composer-draft-reconciliation.test.mjs tests/interfaces/desktop/desktop-message-controller.test.mjs
node --test --test-name-pattern '^shipped' tests/public/queue-composer-transfer.test.mjs
```

The new tests execute complete shipped browser modules in Node vm, using a
layout-free DOM double. Six names identify intended Web1280, WV390/520 and
Mobile320/390/430 paths; they do not compute or render those viewport geometries.
Both roles, stable and absent identity, scoped draft, replace/cancel, compact DOM,
source navigation hash/current/connected-node fences, Escape ownership, late
capture, explicit error, original prompt, queue transfer and recovery are covered.
Real Desktop command owner tests retain the exact reply in receipts across
reload/duplicate admission and reject foreign/malformed context before effects.
The storage-failure check uses the existing owner, keeping the in-memory draft.

## Source review

Reply is first in the shared action row, title/aria-label is Reply-to-message,
and source-less/subagent/trace rows have no action. Preview is immediately before
composer-main. A shared CSS primitive covers all actions, including 44px narrow/
touch targets, wrap and focus. Source navigation uses existing exact-history
routing; client-namespace users whose original turn is unavailable remain a
readable retained context and fail source navigation visibly instead of guessing.

## Limits

The first related 92/92 run included two inherited queue tests which launched
isolated headless Edge. This incidental browser run is disclosed, not reused as
new Reply visual/input evidence. The final gate excludes browser tests. No new
actual geometry/contrast, native Enter/Space/dialog behavior, touch, installed
VS Code, manual screen reader, installed-runtime restart or provider effects
are claimed. Web/WebView/Mobile use one controller and existing transport owner;
full-app selection/action wiring is reviewed in source. No release or PR work.

Preserved contracts: exact command/retry identity, UNKNOWN receipt semantics,
independent selected quoting, existing attachment/reference/draft/queue ownership,
Workspace/Stream identity and no account/provider mutation. Affected contracts:
MSG-001, MSG-002, UI-001, SYS-001, SYS-002, USG-001, PERF-001.


## Send/history codec correction

Architect findings on9adde47b were independently reproduced on the actual
capture -> prompt -> Desktop controller and capture -> application history paths:
a100000-character original rejected a short answer and a literal closing marker
lost its context. The retained parent-reproduction script gives red2 then green2.

The new context schema is bodyPrefix/bodyLength/isTruncated+exact source. Unit is
UTF-16 code units from one immutable canonical string. Captured prefix cap4000,
preview cap240/two lines. The final prompt budget includes actual JSON escape
expansion and all fixed fields, keeps selected quotes/request exact, chooses the
maximum safe prefix, and refuses identity-only overflow before effects. New
message-reply-codec tests execute both production codecs and real Desktop intake,
receipt retry/history, multiple selections, marker literals, malformed boundaries,
near-limit surrogate boundaries and full-source navigation. Queue prepare also
proves canonical context restoration without inflation. Backend parser's legacy
malformed request-only projection has zero parsed items/source authority.

No CSS/index/shell geometry changes in this correction. Queue/history captions
reuse the already accepted Reply label instead of calling a prefix a quote.
Related legacy history assertion batchScoped:true also reproduces on exact
published def68d2a, whose source equals84105ee1 except release metadata. It is
reported separately and not changed here. Architect-reported unrelated lifecycle
revision:0 baseline failures are likewise out of scope. No new GUI/browser runs.

The same focused review found and fixed client-namespace user hashing: the
captured namespace identity must accompany version3 while computing the full
body digest. A red/green source-navigation check retains clientUserMessageId
across later provider item hydration. Neither body-prefix capture nor the
240-unit preview can end on a newly split surrogate.

Final targeted gate: focused36/36; related176 pass +2 independently reproduced
published-baseline failures (generic annotation persistence writes0!=1 and
legacy batchScoped:true expectation); explicit Node-only queue4/4; syntax12/12;
real original-path reproduction red2->green2. These two baseline cases remain
unchanged rather than being skipped or weakened. Initial old v3 representation
has not been published; malformed retained data remains visibly blocked in the
composer. Shared shell/style/index blobs are unchanged from accepted9adde.


Additional focused command:

```powershell
node --test tests/public/message-reply-codec.test.mjs tests/public/message-reply.test.mjs
```

Final codec gate grows to36/36 including the extra namespace/surrogate cases;
the standalone codec subset is11/11. Both legacy baseline failures are retained
in the related log and separately reproduced on published main.


## Literal ordinary-text projection correction

A separate a702 regression matched a standalone closing marker plus request
heading without an opening frame. Both UI/domain owners now require a leading
legacy opening container or a leading generated Response-annotations service
heading before the paired opening/closing container. Prose/fenced examples and
standalone closing markers/headings stay literal through normalizedUserMessage
and displayUserPrompt. Malformed intentional historical frames still expose only
the old readable request, without item/source authority. Production caller red1
plus retained legacy positive1 -> green2; final focused38/38. No copy/CSS/HTML
change. Exact preceding a702/v3 evidence remains preserved.

A related queue regression from tightening the opening frame exposed the outer
Task-reference composition boundary. Backend annotation projection now delegates
that outer wrapper to taskReferencePromptDetails before applying its strict
annotation frame. The structural codec still rejects arbitrary prefixes. The
existing whole-structured-draft queue test remains unchanged and passes again;
a new canonical-wrapper test verifies the owner boundary. The intermediate
bc6c0425 result and first failing log are retained; the final result supersedes
it before any Integrate or publication.

Final superseding non-GUI gate for the literal-frame/outer-Task correction:
focused39/39 (codec14), related176 PASS + the same2 published-baseline failures,
explicit Node queue4/4, original long-source/marker reproduction2/2, syntax12/12,
diff-check clean. Initial related175+3 and intermediate bc6 are retained as
diagnostic evidence; final176+2 closes the additional queue regression without
changing its existing assertion. No GUI/browser, layout/copy/style delta.
