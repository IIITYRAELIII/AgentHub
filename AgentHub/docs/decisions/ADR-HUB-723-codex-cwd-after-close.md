# ADR-HUB-723 — Codex working directory and Task Close

Status: Accepted

[ADR-HUB-745](ADR-HUB-745-codex-cwd-after-delete.md) extends the retention
rule to confirmed Delete and defines Workspace cwd inheritance for live copies.

The durable catalog owns Codex Thread identity and creation context. Dashboard
Close owns Task artifact cleanup. An exact owned Codex Thread remains selectable
when its Task is closed and its checkout is absent. The Close outcome identifies
the removed worktree. Already retired copies may use the closed Task's retained
repository reference to identify the managed checkout. Keep compatibility while
supported databases contain such retired copies without a removed-worktree entry.
Live copies still require the managed Git ownership proof.

Dashboard Start retains the explicit Codex Stream working directory and keeps
the managed Task checkout for edits and Task Git operations. Existing Codex
Threads retain their ID. Before sending, resolve the exact binding and current
Stream setting. A closed checkout can use the configured Workspace directory
when it has no Stream override. A missing cwd or a foreign managed cwd fails
before a provider turn starts. An existing explicit cwd can be outside the
project catalog. Pass the chosen cwd explicitly on Codex
start and resume. Supply the verified Task checkout to the agent for file and
Git work when starting a Task with a separate cwd. Follow-up turns use the
latest durable claim on that exact Thread while the Task remains open and
assigned to the same Stream. A closed or displaced claim cannot authorize
edits or revive an older claim. The checkout augments the existing workspace-write
roots. In a release-enabled Workspace, a missing Task checkout leaves the turn
available for independent requests and defers Task file edits and Git operations
until the checkout is available. When the release workflow is disabled, a Task
without a managed checkout uses the ordinary project access rules.

Desktop/Web and Telegram keep the original Thread and project binding for
history, receipts and selection. Ordinary Desktop/Web sends resolve the current
Stream binding, including when the composer carries stale Thread fields.
Existing queue identity and provider acceptance rules continue to apply.
No catalog migration is needed.
