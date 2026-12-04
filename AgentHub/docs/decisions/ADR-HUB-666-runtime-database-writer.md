# ADR-HUB-666 — One admission queue for runtime.sqlite

## Decision

The Hub advances writes to its physical runtime database through one
AsyncSqliteMutationQueue keyed by the data directory. Runtime snapshots keep
their existing preparation order and worker. The worker starts and writes
inside an admitted slot, and only its original response releases that slot.
Snapshot preparation and independent journal, command-ledger and trace writes
retain their existing owners.

Provider terminal rows and their outbox, runtime markers, file-transfer SQL,
Telegram bindings and maintenance checkpoints share this admission. File
transfer keeps its effect ordering in its existing lane. Each authorization
or accounting transaction acquires a short slot and releases it before calling
output. Warm terminal and maintenance reads observe the committed WAL
generation without entering the writer. Before a runtime is Ready, its existing
cold migrations still initialize their schemas.

Storage proofs and Git preparation occur before the SQLite attempt. When an
external SQLite writer is busy, the maintenance caller renews its proof before
trying the same CAS again. It also renews the proof if admission would wait
behind another runtime write. This keeps retained checkout and retirement
ownership checks independent from the transaction retry.

## Process handoff and compatibility

The live Hub advertises the runtime checkpoint protocol with its original
instance lock. An installer or panel helper submits only typed maintenance
creation or revision-checked transition over authenticated Desktop control.
The receiver rechecks the instance, data directory and allowed original scope.
The maintenance CLI dispatches approved installer cleanup to the live owner,
including its existing retention lease and durable effect checks. Its file
work runs outside SQLite admission.
An ambiguous response does not trigger a direct local mutation. The existing
operation row and revision remain authoritative.

A stopped helper temporarily takes the existing instance socket without
publishing a runtime health record. A concurrent helper waits for the slot,
then checks the revision against the committed result. SQL and its result
remain unchanged across the subsequent owner start. The socket name uses
the physical data directory, so a Windows junction cannot create a second
owner. If a running older Hub advertises its launch-path socket, its recorded
token must match that socket before a helper uses the existing direct
transition and SQLite BUSY policy. Startup also respects that live socket.
The new path preserves the existing database format and tables.

## Evidence

Tests use actual file-backed SQLite and the authenticated Desktop transport.
They cover one blocked writer, independent committed reads, an unrelated
write during a held proof, retry after external BUSY, a subprocess helper,
lost reply with stale revision on repeat and stopped-owner exclusion. The
existing save trace distinguishes admission to runtime.sqlite from the
off-thread SQLite attempt and its contention wait.
