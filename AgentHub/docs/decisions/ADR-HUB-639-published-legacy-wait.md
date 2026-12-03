# ADR-HUB-639: Wait on the published 2.1.31 predecessor

The 2.2.0 recipient requires atomic wait-admission protocol 2. The published
2.1.31 build 29931213 (source `8bd28c9a278b9541faa8e339d59f34811aa17395`)
omits that capability in its authenticated health reply. Its original
installer protocol nevertheless fences the ordinary admission path while
the maintenance original is active.

Negotiate protocol 2 when advertised. For that exact predecessor only,
verify the existing prior manifest SHA-256 and source, the authenticated
Ready Node, and the idle admission gate identity before registering a
legacy wait. Continue against the same physical installation and lexical
admission root. Read the closed gate, exact original and revision, zero
active and unknown work, and no pending admission from the same Ready
process before transitioning the original to stopping by revision CAS.
The existing native process fence remains authoritative for retirement.

The legacy wait closes admission earlier than protocol 2, so subsequent
input waits in the existing durable queue. Joined pre-stop refusal settles
the original in the existing journal. The 2.1.31 runtime has no v2 wake or
worker-death reconciliation endpoint. Recovery after losing the installer
process remains subject to the legacy runtime's existing recovery behavior.
For verified calendar runtimes with a valid date before the original autonomous wait
contract on 2026-11-18, including `2026.10.12.1`, the installed manifest proves
that wait is unavailable. The same applies when the authenticated exact
live Ready process returns a health response without the cutover capability.
On the user's instruction the common entry selects the existing force path
in these cases before recording a wait original. It records the requested
and effective modes and the reason on the same operation. The force path uses
the existing retained native Host and Node proof. A failed drain, a timeout
or a malformed capability does not escalate a negotiated wait.

The fallback binds the selected old processes in the original. If the
native stop checkpoint refuses or its reply is lost before the first
native call, the installer settles the same original at its observed
revision. If it cannot prove that settlement, it keeps the original and
its selected processes for readback. A joined pre-stop refusal grants no
replacement or additional retirement attempt.

This decision narrows the protocol 2 requirement in ADR-HUB-582 for this
one published source. Remove the predecessor branch when that release is
no longer a supported direct update source.
