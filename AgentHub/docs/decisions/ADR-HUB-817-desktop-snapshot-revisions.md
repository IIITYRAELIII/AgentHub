# ADR-HUB-817 — Source revisions for Desktop Dashboard snapshots

Status: accepted
Date: 2026-12-24
Contracts: [PERF-001](../contracts/PERF-001-local-latency.md)

## Context

[ADR-0051](ADR-0051-task-journal-and-git-review.md) joins exact Task bindings
to terminal journal records. A journal write can change the card's history
without changing the Task row. The former snapshot token used the global
journal revision and SQLite's external data version to observe that case.
Those signals also invalidated snapshots after commits unrelated to the
Dashboard and caused reads to restart with identical inputs.

## Decision

The existing SQLite owners maintain three counters for Desktop snapshot reuse:

- The board counter covers Task rows, checklist items, column order and the
  Notes comment.
- The Task history counter tracks the existing per-Task projection revisions.
  Exact bindings, terminal eligibility, displayed title and status, Thread
  identity, project root and completion time participate through that
  projection. An unbound journal record or a change limited to an unprojected
  field leaves this counter unchanged.
- The Workspace counter covers Workspace, Stream, Thread and developer-rule
  revision records, Workspace folders and their order, Dashboard bot bindings
  and the folder policy rule metadata and links used by the catalog.

The source write and its counter update commit in the same SQLite transaction,
including writes made through another connection. Rollback preserves the old
counter with the old source data. The Desktop snapshot owner continues to
validate revisions around reuse, preserving the content-derived collection
versions and delta recovery. The counters serve snapshot invalidation only.

## Migration

Writable schema setup in the existing owners installs the counters and
triggers atomically. It keeps existing Task, catalog and exact history data.
Readers use the scoped board token once it has the board counter and, if the
journal table exists, the Task history counter. A database without a journal
table can use the board counter alone. Readers use the scoped Workspace token
once its counter exists. A scoped token has a distinct prefix, so switching
from a legacy token invalidates the old cache entry.

Until the required counters exist, such as on an older database opened
read-only, readers use the previous conservative tokens. The board token uses
its mutation counter, the durable journal revision when present and SQLite's
external data version. The Workspace token uses the catalog connection's
change counter and SQLite's external data version. The legacy path stops
applying to a database as soon as writable setup provides its required
counters. Remove the fallback when pre-migration databases can no longer be
opened read-only in a supported workflow.
