# Answer card hydration (HUB-826)

## Context

The saved form reaches the browser independently of the already-rendered
conversation. A delayed form read previously hid the readable answer.

## Decision

Keep the readable answer in a folded card during hydration. Join concurrent
lookups by exact provider, Thread, Stream and client message identity.
Apply confirmed forms to the requesting card and retain its open state. A
missing form leaves the available presentation intact. Legacy raw input with
routing fields continues to use the reserved line during lookup.

## Verification

Hold the form reply while the chat remains usable. Check the original readable
answer and composer, then the hydrated card and exact destination after release.
