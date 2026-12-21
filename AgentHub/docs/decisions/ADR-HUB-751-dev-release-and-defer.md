# ADR-HUB-751 — Build from pinned dev and defer Task effects

The Accept portion of this decision was superseded by
[ADR-HUB-767](ADR-HUB-767-accept-integrate-receipt.md).

The tested integration can contain edits introduced by the actual dev
conflict resolution. Preparing another branch by merging Task heads can lose
those edits. Release preparation now starts from a pinned dev commit and exact
tree. The receipt belongs to the release Task and records the included Test
and Await results at the pin. The build remains independent of the preparation
checkout and later integrations.

Accept reads the verified dev result under the existing Task and repository
ownership, and persists the acceptance with the status change. Defer uses
the inverse of each retained before/after integration pair. It appends the
resulting tree so commits, receipts and the histories of other Tasks remain
reachable. Restoring a Defer reapplies its effective change before applying
the new source correction. Review of a conflict resolution is bound to the
captured Git inputs and cannot alter paths Git composed automatically.

Integrate from In Progress or Blocked compares the immutable Task base with
published main and its source-only projection. When main advances, the
successful original receipt advises the agent to review the base changes
and use Task Rebase if needed. A clean merge sets Test. A real Git conflict
still follows the same conflict path.

Legacy ref retirement is an explicit activation action. Preview uses the
exact old commit, dev commit, current Await results and merged tree. A unique
legacy change stays in its existing branch until it is represented in dev.
Successful activation retains the old head at a historical archive ref.
Old checkouts, evidence and publication identities keep their original paths
and IDs. The preview and activation have no installation or publication effect.

Release pinning uses the same tree proof as Accept. A Task commit that remains
reachable after its changes were removed cannot enter the release checklist on
that basis. Legacy Await results superseded within a verified earlier
composition retain the exact approved selection, archived tree and original
base. They can be carried forward only when a replay from that base proves
that the approved effect is still present in the pinned dev tree.

The migration can itself update a previously accepted path. When activation
identifies that exact Integrate, Git first proves that the original legacy
composition was present in the preceding dev tree. It projects only the
verified migration delta onto the archived composition and checks the result
against the current dev tree. The retained original archive and the
reproducible projection let subsequent pins verify the exact Await results
independently of other Test work.
