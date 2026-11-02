# Read acknowledgement document attribution

## Context

The user reported a missing Ready marker while using another chat. The exact
final had a canonical read acknowledgement, but retained read-marker events
identified their document using a different random ID from snapshot events.
There was no stored mapping between them. Two documents projected different
selected Threads in the same bounded interval; temporal proximity does not
prove which snapshot document emitted that acknowledgement. Focus, screenshot
document identity and human attention cannot be recovered from that ACK.

## Decision

Extend the existing read-marker observations with the existing snapshot
document-instance ID and bounded event-time selection/pane, snapshot version,
visibility and focus facts. The existing authenticated telemetry sanitizer
accepts only those diagnostic identifiers and fixed states; it still discards
content, URLs, titles and arbitrary metadata. No new event producer, registry,
timer, transport or retry loop is introduced.

The accepted read criterion remains rendering the exact terminal in the
selected visible chat after the existing paint checks. Focus is measured only;
it is not a new gate. The server account cursor remains authoritative. A later
receipt or clear may occur after navigation and reports that later selection
without rewriting the original admission observation.

The existing paint owner accepts an optional context reader separately from its
paint observer. Started context is labelled initial; every terminal branch
re-reads it, including hidden/superseded cancellation and observer failure.
Unavailable context clears the earlier context fields and is explicitly labelled.
The static original read identity and measured outcome stay intact. Cancellation
does not invoke the paint observer or classify hidden DOM as successful paint.

## Evidence and limits

Focused behavioral coverage uses two isolated documents and actual client
assets: an unselected document sends no ACK; hidden exact history stays unread;
the visible document admits an exact read even when unfocused; navigation before
the held reply changes receipt-time facts only. The other document learns the
canonical cursor through the ordinary snapshot owner without sending a read.
Telemetry intake coverage retains only bounded facts and rejects unrelated
metadata. These checks verify attribution and preserve existing behavior; they
do not prove a repair of the historical missing-Ready incident.

The previously deferred proposal to change the read criterion remains deferred.
Historical traces are retained unchanged. Missing provenance stays unknown;
new observations become useful only after the release owner applies these
exact client and trace-intake bytes and captures a subsequent original case.
