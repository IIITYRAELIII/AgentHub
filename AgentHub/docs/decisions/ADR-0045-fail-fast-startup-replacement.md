# ADR-0045 — Fail-fast startup and replacement wait

## Status

Accepted for HUB-224. Refines RST-001 replacement readiness, startup failure and
restart UI rules.

## Context

A failed replacement took the instance lock and then hit a startup error.
Bootstrap set a nonzero exit code. The partially created pipe, SQLite handles
and timers kept the process alive with a lock marked `ready: false`. The old
runtime waited out the 120-second readiness timeout.

Production restart history showed the other half of the problem: HTTP of a new
process returned 10–11 s after its lock, and readiness followed 23–89 s later,
while the minutes between a restart request and cutover were spent by a still
serving previous process.

## Decision

1. A startup failure is fatal for its process. Bootstrap uses the fatal process
   handler with an explicit exit after best-effort shutdown, so a half-started
   process cannot keep holding its instance lock.
2. The replacement wait follows the exact replacement identity captured at lock
   ownership (PID and instance token). When that process is gone before
   readiness, the wait ends immediately, its lock is released and recovery of the
   previous runtime proceeds. A lock owned by a different or stale process does
   not end the wait; the readiness timeout still bounds a live, unready owner.
3. The restart UI shows only confirmed facts: time measured from the start of
   the wait, «previous process still answers» only after a successful health
   response, and — after a failed restart — the persisted failure reason once per
   operation while it is recent and no later restart has succeeded.

## Consequences

- A failed replacement costs the time of its own failed startup instead of the
  full readiness timeout, and clients learn the reason after the previous runtime
  recovers.
- The guard that denies containing projects execution authority is unchanged.
- Regressions cover a fatal startup with an open handle in a real child process,
  immediate detection of the captured replacement's exit, a stale foreign lock
  owner and the restart failure projection.
