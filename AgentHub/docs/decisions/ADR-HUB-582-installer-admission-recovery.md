# ADR-HUB-582: Installer admission and recovery

The Windows recipient verifies its worker and derives the account for ACL
from that Windows context before stopping Hub. Rollback uses the retained
launch address and verifies the launched Host, Ready Node and configured
web listener under the same runtime directory.

A running installer owns message admission only after entering actual stopping.
Force preflight and waiting leave admission open. Force fences at the native
retirement boundary after validating and retaining target process handles. A
wait claim protects the idle runtime while its installer is alive. An abandoned
intent before native retirement does not hold admission. After native
retirement begins, a surviving Ready runtime can reopen admission when the
installer worker is gone before the apply checkpoint. Exact worker retirement
and selected Ready can mark the original unknown for reconciliation. The
disposition does not certify that no processes were stopped.
A recipient without the atomic
wait handshake refuses wait mode before recording a cutover. A transient IPC
timeout while waiting rechecks the same native process and observes the same
original before proceeding.

The installer writes the applying phase before launching package installation.
If recovery fails before that phase, the original records typed pre-apply
evidence. A different positively selected Ready runtime can settle that exact
original by revision and wake the durable queue. Failure after applying retains
the unknown outcome. An installer awaiting reconciliation has finished stopping.
