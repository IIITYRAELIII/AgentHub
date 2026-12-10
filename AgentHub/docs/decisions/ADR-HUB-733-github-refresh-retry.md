# ADR-HUB-733 — Retry an unresolved GitHub refresh

Accepted source contract: REL-001. This revises the uncertain-outcome rule in
ADR-HUB-640. The credential owner keeps the selected profile, original proof,
and five-minute cadence. On an uncertain attempt it reads the result first.
An explicit exchange retry follows only a response of `unknown`; unavailable
and pending continue to use readback. The original access token stays expired.

The Worker serializes admission for that refresh grant. It checks the original
proof, result, and current admission before restarting an unresolved exchange.
The credential owner joins profile publication and refresh dispatch on the
selection lock, then releases it before waiting for the Worker response.
Clients using the previous protocol retain readback-only behavior for already
admitted exchanges. If GitHub already redeemed the grant and the new pair
cannot be recovered, GitHub's rejection requires interactive sign-in.

The Hub reports recovery while the account is selected but has no usable
access token. The accounts panel allows manual sign-in and the feedback form
shows the selected author while waiting for restored access.
The same atomic credential owner changes the next snapshot to connected after
a successful rotation. A previously deployed Worker can exchange a grant it
has not admitted and recover a stored result, but reopening its unresolved
admission requires the updated Worker.
