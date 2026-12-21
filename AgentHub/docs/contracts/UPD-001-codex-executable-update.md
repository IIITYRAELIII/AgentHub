# UPD-001 — Trusted Codex executable update channel

## Identity and owner

`CodexExecutableUpdateService` is the only owner of the Codex executable
selection used by the Hub-owned App Server. Its durable record is
`data/codex-executable-state.json`. The App Server lifecycle consumes the
selected executable and reports startup success or failure; it never discovers
or silently changes versions itself.

An executable identity is the tuple `canonicalPath + version + sha256 +
publisher`. A path or a version alone is not an executable identity.

The selected Windows identity additionally binds a content-hashed plain-file
bundle manifest and the effective `code_mode_host` feature. Same-version bytes
in a different official directory are a different identity. Enabled code-mode
requires its own helper; MCP read success alone does not establish shell/tool
availability. See ADR-0138.

## Trust boundary

- First-start discovery is Windows-only. It enumerates the Hub-managed OpenAI
  standalone package and the installed OpenAI Desktop and VS Code layouts for
  the current user. On manual Windows x64 update checks, Hub reads the stable
  channel and exact release checksum from `releases.openai.com`. It validates
  the official archive and main publisher before publishing the versioned
  package. A direct installation with an equal or newer version supersedes the
  previous source through the ordinary candidate proof. Existing usable
  installations remain available for startup and rollback.
- The main `codex.exe` of every managed candidate must have a valid
  Authenticode signature whose signer subject is OpenAI, must remain inside its canonical allowed install
  root, must report a parseable Codex version through a bounded `--version`
  invocation, and must have a SHA-256 digest computed from the same file.
- Authenticode and version results are bound to the accepted bytes by hashing
  immediately before and after signature verification, then hashing again
  after the bounded version process. Verify the complete bundle first and hold
  its exact files and directories through version and feature probes. Any
  transition between those observations rejects the identity.
- Adjacent executables, DLLs and other files carry names and observed hashes
  for local identity and custody. Hub does not require their signature, publisher,
  or reference hashes from a vendor. See ADR-HUB-496.
- Those expensive observations are retained by the executable owner for that
  exact canonical path, source and SHA-256. Unchanged bytes reuse the recorded
  OpenAI signer and version, including after a Hub restart; a path, size or
  modification timestamp alone never permits reuse. Signature revocation is
  not re-evaluated for unchanged bytes (ADR-0026).
- Selection compares parsed versions, including prerelease identifiers; file
  or directory modification time is never update authority.
- The update channel never downloads, installs, copies, patches, or executes an
  untrusted candidate. A configured manual executable is an explicit operator
  override outside managed discovery and is diagnosed as such.

## Activation invariants

- An explicit version pin preserves the chosen version and disables managed updates. The existing explicit
  executable path remains the strongest manual pin.
- A new executable is not active until a bounded isolated compatibility canary
  succeeds. The canary covers App Server initialize/health, new Thread,
  restart/resume of that Thread, ordinary turn, isolated Agent Hub-shaped MCP
  read, one real safe shell execution with an exact nonce and exit-zero proof,
  cancel, and a successful following turn. Canary runtime state and auth
  copies are removed after the result is recorded. Transport RPC acknowledgement,
  asynchronous model-turn completion, cancellation, and the whole scenario use
  separate bounded deadlines; an RPC deadline is never reused as a model SLA.
  The model proves application-context delivery with a public verification code
  from the supplied context. The canary then calls its isolated `agent_hub` tool
  through the same App Server and Thread, requiring both the successful
  protocol response and exactly one authenticated read on its test server.
  An earlier App Server that explicitly lacks this RPC may still use the
  model-driven MCP turn, only after method-not-found with no observed read or
  rejection. A timeout, transport refusal or incomplete read never falls back.
  The legacy MCP turn answers only a safely auto-answerable elicitation bound to
  its exact isolated `agent_hub` server, Thread and MCP turn.
  For shell execution, Hub sends one fixed System32 PowerShell argv to the same
  App Server's `command/exec` in the isolated cwd with read-only sandbox and
  network disabled. The matching buffered response must give exit zero, the
  literal nonce on stdout, and empty stderr. A malformed result, timeout or
  refusal cannot trigger a second attempt. Only explicit method-not-found permits
  the legacy synthetic shell turn. That turn permits exactly one command-only
  approval after its exact accepted turn and observed command item are bound.
  The isolated cwd and local environment
  must execute only the generated literal `Write-Output` nonce through System32
  Windows PowerShell or valid Microsoft-signed PowerShell 7 at its fixed Program
  Files path. Remote environments and other shells are refused.
  A request arriving before the turn RPC reply waits for that same reply; it
  never supplies its own turn authority. The response is `accept` for this item,
  never session approval or a policy amendment. The deterministic prompt states
  that same command. Missing/foreign identity, changed cwd/command, stdin/network
  approval, another item or a repeated request fails closed. Every other inbound
  request fails the canary closed.
  The MCP capability is carried in the middle of a long application context,
  not a short token-only entry. Hub transmits a complete ordered instruction
  snapshot in UTF-8-bounded entries (less than 3000 bytes each), refreshed for
  each launch and reused unchanged by retries. The snapshot supersedes prior
  Hub instructions, including sections removed from the current configuration.
  This protects each turn start, including the next turn after compaction.
  Provider-internal compaction during an active turn can still remove application
  context before the following turn; this is a known provider boundary, not
  evidence that the rules remain present throughout that active turn.
  Cancellation is sent only after the accepted turn emits its exact
  `turn/started` lifecycle event; RPC acceptance alone is not evidence that a
  turn is active.
  Restart/resume begins only after the previous child emits process `close`, so
  its isolated SQLite state cannot overlap the replacement App Server.
- An ordinary startup freshly verifies the persisted last-known-good, including its complete bundle and
  effective features. Unchanged bytes reuse recorded publisher/version trust.
  A missing recorded bundle requires an explicit replacement. Before probing
  a recorded bundle, compare its current file inventory with the recorded
  identity. Native custody hashes each opened member against that identity in
  one pass while acquiring the same handles it holds through launch. Prior manifests validate against their original digest;
  publisher fields do not participate in comparison of names, hashes and
  effective features. Unknown verification failures still refuse. A legacy
  main-only record is enriched once; an enabled code-mode bundle without exact
  safe-tool canary evidence must pass that
  strengthened check once before use. This migration ends when all retained
  identities carry their bundle and exact safe-tool proof.
- Keep the exact successful safe-tool proof of the last-known-good bundle
  independently of later background results. A failed replacement does not
  invalidate that proof. A legacy record without matching evidence must earn it
  before launching code mode.
- Before spawn the selected bundle is held through read-only native file and
  directory handles that forbid writes/deletion/rename, validate canonical plain
  paths, and hash the held files. The lifecycle re-reads exact durable
  selection and proves custody is still live immediately before spawn.
  A freshly inspected recorded bundle can transfer that same live custody to
  selection after the complete recorded identity and feature checks succeed.
  The Windows custody process reads its JSON request as explicit UTF-8 on
  stdin so canonical paths and file names are independent of the console code page.
  Custody lasts until that exact owned App
  Server's process `close`, including initialize-to-first-tool. Release frees the
  old bundle for the relevant installer. The standalone layout holds
  the entire vendor package, including files outside `bin`. Hub never mixes
  files across packages or rewrites an active package. A pre-spawn disappearance uses the
  same single retry decision; no tool/turn/command effect is replayed.
- The owner checks official release metadata in Accounts. A separate
  Install action labeled with the offered version stages the exact manually checked
  release. A Restore action labeled with the available backup version selects
  the latest verified backup. Selection and previous-version receipts retain two
  backups per provider. The existing lifecycle admits the switch only when runs
  and RPCs are idle, fences new RPCs, and initializes without attaching an
  existing Thread. Successful Codex activation refreshes the model catalog
  through its existing owner. Stopping Hub or changing the active identity
  fences stale catalog results. Rollback and deferral do not refresh the catalog.
  No periodic update runs. The installed release's recommendations and
  recovery of an absent CLI are the automatic triggers described below.
- A healthy transport is never replaced while a Codex run is active or requires
  recovery. A definitively unavailable recorded bundle with no running provider
  child may be replaced through the same verified owner while saved run lanes
  retain their own current-process identity; activation never recovers an old turn. Missing
  binaries never authorize clearing custody, inventing terminal state or replaying
  input. Discovery alone remains deferred while a healthy provider is busy.
- Successful startup atomically advances both `active` and `lastKnownGood`.
  State writes flush the unique temporary file before renaming it over the
  canonical record. A write or flush failure rejects selection and preserves
  the previous record. Atomic rename alone does not guarantee data durability
  after power loss. Corrupt state still fails closed; operator recovery must
  preserve the damaged record and repeat normal trust and compatibility checks.
  Canary or startup failure keeps or restores the previous last-known-good
  identity. Unknown or missing last-known-good state is reported and never
  guessed from modification time.
- Repeated discovery of the same executable identity is idempotent. A failed
  identity is not retried until its bytes change.
- Rollback is bounded to one last-known-good attempt per failed activation; a
  rollback loop cannot keep the Hub startup pending indefinitely.

## Confirmed release recommendations (ADR-HUB-770)

The installed application ships one versioned list of exact recommendations
for Codex, Claude Code and OpenCode. The release uses version-addressed
official package metadata and each executable owner's existing archive,
publisher, compatibility, and activation checks. The list does not consult
vendor channels to choose versions. The manual Accounts actions still consult
their existing channels.

An updated Windows x64 Hub reconciles its list in the installed app after
startup. Installed automatic upgrades require a saved provider login and
apply only to an absent or older CLI; equal and newer versions stay in place.
The same admission, activation and rollback owners are used as for manual
updates. Each provider is independent: failures remain retryable when that
Hub release is next started; successful and intentionally skipped decisions
survive restart. Reconciliation does not reapply a completed upgrade after
the user chooses a backup. A clean installation has no prior-release
reconciliation.

On first use, a missing CLI can use a verified installed copy or, with saved
login evidence, install the exact recommendation without waiting for a Hub
upgrade. A working manual path and the Codex version pin keep their existing
priority and the configuration is preserved. A definite absence differs from
an unverified executable, an unreadable directory or a timeout. A provider
which cannot prove saved login without its CLI does not authorize a download.
Provider auth and profile files stay with their owners; diagnostics and the
release receipt contain no credentials. See [ADR-HUB-770](../decisions/ADR-HUB-770-recommended-provider-cli.md).

## Diagnostics

Runtime health exposes the configured policy, selected active identity,
last-known-good identity, highest trusted candidate, canary result, deferred or
blocked reason, and last error. It never exposes auth material or executable
contents.
On Windows, a configured filesystem path that definitively no longer resolves
allows startup through the existing installed-candidate policy, including the
exact version pin, custody, and required compatibility checks. A manual command
resolved through PATH, a permission or execution error, and an initialize
failure do not authorize this recovery. An ENOENT at spawn permits the existing
one retry only when a second filesystem check confirms the same selected file
is gone. The configured path remains stored, and is preferred on the next
startup if restored. See [ADR-HUB-749](../decisions/ADR-HUB-749-missing-codex-override.md).
The absence check accounts for Windows spawning a file through its `.com`
or `.exe` suffix when the configured spelling has no matching file.

For recovery from a missing override, authenticated health exposes the
configured path and its missing status separately from the selected and active
identities. If recovery cannot select an executable, the startup error includes
the missing path, selection failure and the setting to correct.
A main executable signature refusal reports a bounded Authenticode status.
Historical member-signature diagnostics in durable state and prior installer
receipts remain readable. The autonomous Windows installer checks the recorded
identity before stopping the old runtime. If its main executable is missing,
the original installer receipt records a pre-stop refusal unless the incoming
runtime supports exact missing-copy recovery and the unpinned owner has saved
Codex login. That exception is reported as unchecked; it does not claim that
the replacement is available. Incomplete enumeration,
signature timeouts and unavailable inspection do not establish absence. A positive preflight is availability evidence only; normal
startup still verifies custody, canary requirements and Ready, with existing
rollback. The preflight neither runs a compatibility canary nor updates
the executable selection state (ADR-0017).

Manual update progress and candidate identity are separate diagnostics;
they do not masquerade as a provider initialization failure.
Successful real initialize reconciles its failed provider startup operation and
capability at the canonical startup coordinator, without replaying completed
startup work. Running alone is insufficient. Unrelated failed startup stages
retain their exact failure; there is no old-user-turn recovery stage or retry
(ADR-HUB-476).
The startup screen exposes current backend capability errors separately from
completed historical startup stages instead of replacing them with a generic
unfinished-stage message. It obtains details through the existing authenticated
runtime-health control; the public health probe still omits provider/local
errors and remains the unauthenticated fallback summary.

Canary failure also leaves a bounded machine-readable content-free protocol
timeline and stderr observation counters under
`data/codex-executable-canary/last-failure.json`. It records
only allowlisted phases, protocol methods, validated Thread/turn identifiers,
statuses, exit code/signal, candidate identity, failure class/code, timestamps,
bounded counts, MCP startup status and read outcome, fixed shell outcome, and
safe-command scope/refusal flags. Arbitrary child stderr, RPC errors, prompts, the isolated
MCP capability, auth material, and response contents are never retained in the
file, attached evidence, thrown error, or canary-owned logs. The isolated run
directory is still always removed.

## Readiness evidence

Executable tests must cover official standalone, Desktop and VS Code discovery, semantic
version ordering, invalid signatures and spoofed versions, exact pin and manual selection,
idempotent restart, active-run deferral, canary timeout/failure, successful
activation, startup rollback, diagnostics, and secret-free state.
