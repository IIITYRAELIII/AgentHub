# ADR-HUB-598 — Addressed citation navigation

Status: accepted

## Context

History renders one final item per turn. A saved citation can still address
an exact retained item omitted from that projection or from the current page.
A version-1 body digest can also include transient projection fields that no
longer survive in either retained copy. Separately, users can submit multiple
annotation batches in one turn, each with its own item 1.

## Decision

- Read a missing or changed agent body from the existing history owner by the
  exact retained provider, Thread, turn and item. Use the same selected Stream
  lineage for this address. Reject ambiguous identities and oversized results.
- Validate the content, rendered surface and selected range hashes before
  revealing and focusing the body. Explain failed verification or a read
  failure in the chat. Keep the saved locator and history untouched.
- New agent body locators hash the exact message identity and body in version
  2. Adjacent trace changes cannot change this digest. Version 1 keeps its
  original projection digest and validation.
- Include the original user command ID as the batch address in new annotation
  prompts. A provider marker may include that exact address with its local
  index. Resolve explicit addresses against the exact annotated commands in
  that turn. Older ambiguous markers remain readable and non-interactive.
- The response card shows that command's per-annotation comment or its message
  body. Keep the selected fragment in the user's annotation card. An older
  locator may be verified against the earlier rendering of a response card
  using the same hashes and native identity.

## Consequences

The bounded read works after reload and outside the current page. Existing
locators still require the original version-1 proof. If the original projection
was lost, an identical visible excerpt alone cannot authorize navigation.
The bare-marker compatibility path remains for retained references and
providers using it. It can be removed only when those sources are migrated.
