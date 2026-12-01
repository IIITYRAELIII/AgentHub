# ADR-HUB-606 — Consecutive tool calls in the chat timeline

The Hub derives compact per-series descriptors from the retained group and
activity order. Native start positions reorder records only within the same
observation sequence. Reasoning, partial answers and addressed follow-ups
remain in the same timeline; consecutive calls form one collapsed block at
their original position.

The chat projection sends reasoning and descriptors, without activity bodies.
Opening a series requests its details through the existing byte-bounded
activity page. Existing Stream, Thread, turn, pagination and archive source
proofs still apply. The previous projection remains readable for older clients
and data without a timeline.
