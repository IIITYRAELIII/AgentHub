# ADR-HUB-619 — Read the retained final for a proven native citation

Status: accepted

A quote saved during a Codex answer can name the native assistant item. Older
rollout history stores a completed answer under `turnId:rollout-agent:final`.
Both identities can belong to the same answer, but matching visible text does
not prove that relationship.

The existing addressed history owner tries the exact retained item first.
Only a miss for a native Codex item may seek a proof for a unique retained
final of a completed turn. The existing interactive rollout worker reads the
local transcript, validates the session and a unique native final for that
Thread and turn, then checks the terminal record confirms the same answer.
The history owner compares the canonical provider body with the retained
body and responds under the original locator identity. The browser continues
to validate all three SHA-256 digests and the exact range before highlighting.

The worker reads only on this explicit path, in bounded chunks with a bounded
record buffer. It decodes only possible lifecycle records and uses no provider
calls, writes, or alias registry. Complete oversized records may be skipped
only when bounded metadata proves they cannot supply or contradict the
requested final. Oversized evidence for that final and unclassifiable
records fail closed. The compatibility path can be removed once retained
histories addressed by saved locators no longer depend on synthetic final IDs.
