# ADR-HUB-594 — Synchronize dev after an agreed local main advance

The local operator advances the agreed main explicitly. The existing
`TaskGitWorkspaceService.synchronizeMainIntoDev` owner accepts
`agreedMainSync: { operationId, workspaceId, previousMainCommit,
expectedMainCommit, expectedDevCommit }` at that boundary, once the new main
is present. It verifies the exact current main and the previous-main ancestry
and binds the original operation and exact dev in the native merge journal.
This input carries no delivery or publication authority.

Conflict preparation and continuation use the same isolated native checkout,
merge validation and dev delivery checkpoints as manual delivery. A repeated
call with the original input reads the same checkout. A stale input cannot
replace its binding. The native delivery intent is recorded before checkout
or dev CAS. After completion, an exact retry verifies the terminal result as
an ancestor of clean managed dev and performs no additional Git delivery.
Primary main, index and working files stay with the operator.

Ordinary Integrate checks main ancestry before detached Task composition. It
does not launch this synchronization. The existing delivery input, locks,
publication checks and journals stay compatible.
