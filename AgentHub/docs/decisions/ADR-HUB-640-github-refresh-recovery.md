# ADR-HUB-640: Resume GitHub refresh in the background

Accepted source contract: REL-001.

The Hub account service schedules refresh at access expiry and uses the existing
credential owner for background and on-demand requests. The vault records the
next attempt time before contacting the Worker. Its existing per-connection lock
joins API, Git, gh and background callers and preserves a single verifier and
a five-minute interval across restart. The timer stops on disconnect, replacement
or runtime pause. Only the currently selected connection can receive a new pair.

An uncertain admission uses a separate read-only Worker route with the original
token-derived key, verifier and deadline. As on the refresh route, the
existing admission protects the one-time exchange. The read-only route can
recover a sealed result even if the admission owner failed before recording
completion. Missing or mismatched admission remains uncertain. A confirmed
rejection or a completed admission whose sealed result is gone requires sign-in.
An expired refresh grant also requires sign-in. The selected credentials remain
protected by DPAPI.

A refresh result is held for up to ten minutes, bounded by the original grant's
deadline. This covers the five-minute retry and allows for response latency.
The separate result and admission objects keep their existing alarm ownership,
including rollback to whole-object cleanup. The browser sign-in window remains
five minutes. An older Worker returns an unavailable readback; the Hub continues
the saved attempt and preserves its verifier until the compatible Worker is
available or the grant expires.
