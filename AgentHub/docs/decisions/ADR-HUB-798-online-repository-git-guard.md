# ADR-HUB-798 — Online repository Git guard recovery

The Server tab shows the repository lock inventory on demand. Protected local
and paired domain owners use the same commands. The independent panel's lock
API delegates online recovery over authenticated Desktop Control and retains
its offline owner when Hub is stopped.

The live Git owner uses its existing repository-scope lease and verifies the
selected record digest, repository, guard and original operation. Named
Windows Job recovery online has only query access. A live Job retains its
guard. Offline recovery keeps its previous native options.

The existing Git recovery receipt remains authoritative. Its successful
readback never claims a result for the original Git operation and never
replays it.

The browser keeps the command ID when the response is lost. After a confirmed
busy refusal, another click on the same selection uses a new command ID.
Desktop reconciliation reads the exact Git receipt and verifies that the
selected guard is gone. This read leaves a successor guard untouched.
