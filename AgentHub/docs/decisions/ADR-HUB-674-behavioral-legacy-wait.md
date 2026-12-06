# ADR-HUB-674 — Verify the live legacy wait fence

ADR-HUB-639 qualified two predecessor builds by fingerprint. An installed
2.1.26 used the same durable wait protocol yet was refused before admission:
unrelated composition edits changed its fingerprint. A second historical
case crossed from wait to force because no wait protocol was available. A
different Host then appeared before the stopped-writer check.

The installer has already verified the selected package, the previous
installation and its manifest, and the native Host and Node identities.
A complete unclaimed original-protocol health response from that Ready Node
offers compatibility. A protocol number, a release version, or an idle
snapshot does not authorize stopping. The installer creates its existing
durable waiting original and observes that same authenticated Node closing
admission and reporting the original's revision. Active work drains naturally;
unknown work refuses. A CAS binds the exact closed and idle observation to the
stopping revision. After native capture and before the first termination, the
installer matches the same process, original, stopping revision and zero
active, unknown and pending work again. The existing native-stop CAS still
owns retirement. There is no separate probe request that can run provider work.

Protocol 2 keeps its runtime-owned atomic close. Unsupported or ambiguous
predecessors refuse before stop. The original request keeps its explicit
mode. Historical readback still reports the mode actually used by already
retained originals. After complete retirement the installer cannot adopt a
different started Host as a recovery stop target. The legacy protocol does
not implement a wake RPC. Keep the existing refused/recovered original and
let legacy admission read its normal journal and queue.

This adapter relies on the documented semantics of the verified installed
Agent Hub protocol. It does not certify third-party runtimes that imitate
health responses. An installer or live runtime crash remains subject to that
generation's original readback and recovery owners. Remove the protocol 1
adapter when it no longer has supported direct update sources.
