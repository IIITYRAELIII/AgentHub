# ADR-HUB-148 — Recover admitted Start without intake

## Context

Task Start durably records `start_effect_state=admitted` before the destination
message-command ledger reserves `mcp:<requestId>`. Process loss in that gap can
leave the original operation pending or unknown and its Task Starting even
though no command, provider dispatch or active worker exists. Prepared-launch
cancellation cannot cross an admitted effect, while rejected-intake recovery
requires a durable rejected command that this gap never created.

## Decision

Extend `hub_task_launch_cancel` with a separate, fail-closed recovery for an
existing destination Stream. The lifecycle owner authenticates the original
Start receipt, Task execution binding, admitted attempt, current revision,
destination and arguments hash. It requires absence from the hot and archived
message-command ledger, runtime deferred intake, persisted and in-memory run or
queue projections, the production provider terminal outbox scalar and retained
legacy payload, and every Task journal/provider command reference.
The Task owner performs that authority and journal preflight before the
permanent fence and repeats it under the final transaction.

The message-command ledger creates a permanent
`admitted-task-start-no-intake-v1` fence under its SQLite writer transaction.
The fence is immutable for the exact recovery identity, blocks late intake and
migration, and is not a synthetic rejected record. The runtime-state owner
serializes and rechecks its projections around that fence. It also creates a
runtime-local fence and holds the shared runtime mutation queue across the Task
operation. Both fences commit before Task no-effect; a second runtime writer
transaction rechecks provider evidence before and after the Task CAS. A
provider outbox commit already queued first therefore refuses recovery;
a later supported commit cannot overtake the durable no-intake result. The Task
journal then atomically fails the exact original receipt with no provider
effect and reopens the Task. A repeated recovery returns the same terminal
result.

An absent or newly planned destination, active original worker, mismatched
Task/revision/attempt/destination/hash, any competing durable or live evidence,
or a changed fence refuses without changing the original lifecycle. General
operation reconciliation may read a terminal Start but cannot send an
unresolved Start into the Git workflow owner.

## Consequences and verification

The gap becomes recoverable without replaying provider work or inventing an
intake rejection. The permanent fence intentionally prevents reuse of the old
message-command identity; a later Start uses a new request ID. Focused SQLite
regressions cover pending and unknown originals, restart/SAME, late reserve,
hot and archived commands, runtime deferred/persisted/live activity,
journal evidence, real scalar and legacy-payload provider outbox evidence,
provider commits ordered before and after recovery, all identity drift,
interruption before Task CAS and after its durable journal commit, exact SAME
after reopen, existing versus new destination, and the operation-reconcile boundary. This is
a shared backend lifecycle change; Web, VS Code WebView and mobile Web use the
same MCP owner and gain no new UI behavior.
