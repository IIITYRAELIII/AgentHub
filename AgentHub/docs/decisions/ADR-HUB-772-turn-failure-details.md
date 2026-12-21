# Exact provider diagnostics on failed turns

A confirmed failed turn can carry a useful provider diagnostic outside the
recognized localized categories. Continue using the original terminal and its
history projection. Preserve the localized categories and add the sanitized
diagnostic of the same native terminal when the provider supplies it. For
Claude's managed turns the existing error answer carries its sanitized
diagnostic. A failure without available detail shows the status alone.

Normalize the diagnostic before it enters Hub storage. Keep one bounded line,
strip transport/request dumps, redact URLs, credentials and provider
identifiers, and render it as plain text. Drop an ambiguous credential-bearing
line altogether; an independently typed code or HTTP status can still be used.
Never infer the detail from neighboring
messages, activity or timestamps. Omissions may retain a reason only for the
same failed revision; the next revision carries its own reason. Old records
without the new optional detail remain valid.

The ready-answer index still stores only the existing compact status and
known code. The diagnostic travels through the exact terminal and chat
history, without loading terminal payloads to compute unread badges. An empty
failed answer keeps its exact terminal identity in the read model. A fallback
for a notification never becomes chat answer text.
