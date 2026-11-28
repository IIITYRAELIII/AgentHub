# ADR-HUB-583 — Deliver recent history through gzip contention

Installed 2.1.32 recorded an ordinary browser history read of 28.060 s
with 2.858 s in the handler and 23.762 s waiting for the gzip callback.
Another history read spent 31.951 s in that callback interval, and a compact
snapshot POST spent 26.136 s. These intervals can include native-worker and
event-loop scheduling. On the working dev build `219e01a5`, the browser's
direct snapshot GET `becdaee3-0a9e-4a5b-9669-eeed7c26eac6` spent another
4.187 s waiting for compression after its 8.394 s handler.

Deliver the already serialized latest history page and interactive compact
snapshot as identity on loopback when the client accepts it. The direct
GET and control POST use the same policy. Remote
connections prefer async gzip, with the same identity response as a fallback
after a 250 ms wait. The compressor keeps its existing slot until
settlement. The late callback may
finish its own trace and cannot change a response already sent. Negotiation
remains mandatory for clients that refuse identity. Older and trace pages
retain their existing transport policy.

Keep the canonical history page, terminal revision and navigation checks.
Connect the terminal retrieval and paint spans to the history request ID,
and the automatic history request to its triggering snapshot ID. The
interval before a history request and the HTTP response are independently
measured under those identities.
