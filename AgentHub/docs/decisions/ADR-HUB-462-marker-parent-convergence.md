# ADR-HUB-462: Exact marker-only parent convergence

Status: accepted for implementation

Myers may align repeated headers across actual conflict boundaries and classify
a marker-only resolution as a clean-context change. The later whole-parent
rejection remains intentional when a parent loses automatic clean content.

Before hunk attribution, the existing owner proves a narrow sufficient case:
the target is one actual parent blob; all four entries have the same regular
mode; automatic and target bytes are NUL-free roundtrip UTF-8. Exact full parent
OID markers have one separator and complete unambiguous ranges. Reconstruction
uses that parent's entire arm in every range, preserving all outside bytes,
line endings, order, prefix and suffix. Only whole byte equality supplies proof.

Whole-parent equality alone, malformed/nested/foreign markers, binary/type/mode
changes or outside edits gain no credit. Unproved cases use existing hunk,
compatibility and clean-context checks. Their unconditional parent refusal stays.
Ordered graph, selected content/history, publication and caller identity/CAS
continue unchanged. No new approval record, writer or release authority exists.

Real Git fixtures exercise both parent choices and loss negatives. The retained
full composition is checked separately through the public source and compatible
operational owner, with candidate/journal/old receipts held unchanged.
