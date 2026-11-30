# ADR-HUB-597 — Recover an existing-Stream Start after intake rejection

## Context

An admitted Task Start can bind the original message to an existing Stream and then receive a durable intake refusal before provider dispatch. If the operation is interrupted before recording its result, the Task remains Starting. Prepared-launch cancellation addresses the earlier case where the planned Stream is still absent.

## Decision

Extend `hub_task_launch_cancel` with an evidence-based recovery for an existing Stream. The caller supplies the original Start request ID, its Task and current revision, and a distinct recovery request ID. The server verifies the unknown original receipt, the admitted Task attempt, and the original arguments and message hashes. It reads the exact `mcp:<original request ID>` command through the ledger owner. Both retained results must confirm an initial failed intake without queue, dispatch, run or provider acceptance. The command's provider Thread must belong to the same existing destination Stream.

The ledger holds a synchronous SQLite reservation while the Task journal compares the original receipt and Task ownership and changes both rows in one transaction. The original Start becomes failed with a structured recovery result, and the Task becomes open. The Stream, its Threads, and the message command remain available under their original identities. An exact repeated recovery reads the stored result. A new Start is a separate operation with a fresh request ID.

## Evidence and limits

SQLite regressions cover pre-dispatch rejection, conflicting proof and newer command revisions, an interrupted recovery readback, rollback between the two journal writes, and repeating the original and recovery IDs. A missing, compacted or ambiguous intake receipt leaves the Task Starting. Existing prepared-launch cancellation retains its original fence.
