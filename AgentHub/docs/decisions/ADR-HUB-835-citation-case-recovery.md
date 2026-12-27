# Recover case changes in Codex citation addresses

Codex may vary the case of letters when copying a compact batch marker.
Its decoded UUID can then point to a different command. An affected retained
answer can contain only the decoded UUID and the projected citation range.

The chat read paths use the same recovery function. The exact command wins.
On an exact miss, compare the compact token to generated markers in the
confirmed preceding inputs of that answer's turn. A single case-only match
for the same index supplies the original UUID. Native live items capture those
markers at the existing item-start boundary. Retained reads use the stored
request and the existing message order. The existing indexed command lookup
protects exact references outside the projected turn.

The correction is a read projection. Source locators, range hashes and
durable messages retain their existing owners. No scan or migration rewrites
stored answers. The decoded-UUID compatibility remains necessary while
supported installations can retain answers written in this representation.

Contract: UI-001.
