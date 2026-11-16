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
The shortcut is enabled only for an actual owned/bound native resolution, whose
ordered parents and recorded binding are independently verified. Ordinary
selected-content replay never enables it: choosing current LEFT there would
self-certify selected loss. Ordered replay uses the separate additional proof
below instead.
Ordered graph, selected content/history, publication and caller identity/CAS
continue unchanged. No new approval record, writer or release authority exists.

The same parser can structurally certify a conflict during ordered replay, but
choosing the current parent alone would be circular. This case additionally
requires an independently bound later native automatic entry that only adds
bytes to the entire earlier entry: exact Git patch offsets preserve all outside
segments, permit complete line insertions and at most one literal insertion per
replaced line. Removals, replacements, moves or ambiguous line alignment get no
credit. All earlier bytes must survive at those exact line/offset relationships.
Every remaining ordered step and selected Task is still checked. A later clean
automatic deletion of prior unique selected code refuses even when choosing
current LEFT would reconstruct the replay's entire target.
Failure of that independent preservation proof is a refusal at this ordered
boundary, not permission to fall through to a looser current-parent replay.

Real Git fixtures exercise both parent choices and loss negatives. The retained
full composition is checked separately through the public source and compatible
operational owner, with candidate/journal/old receipts held unchanged.
