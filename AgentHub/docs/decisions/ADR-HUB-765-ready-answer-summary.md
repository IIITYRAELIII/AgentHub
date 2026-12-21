# Read ready-answer summaries separately from the queue

The ready-answer rows are already published with their exact terminal revision
by the terminal writer. A compact polling client uses these rows and the
account's existing read cursor. It asks for the first and last unread identities,
the latest unread direct and failed identities, and the count and version. It
only loads queued answers as needed in addressed chronological pages.

The summary accepts only bounded indexed evidence on the desktop process. When
a chat has a large unread range, unfinished legacy repair, or a contested read
snapshot, the existing read-only worker constructs the same summary. Compact
pages seek by completion time and turn ID, include a corrected cursor revision
where applicable, and use the exact legacy projection when compact evidence is
insufficient. Writes, migration repair and account cursors retain their owners.

An opt-in flag separates summary and legacy conversation versions. A queued
answer or rendered exact final still needs the ordinary server cursor check.
Queue pages use an addressed view of the existing authenticated snapshot
control, which already passes through the remote relay.
Notification catch-up pages use the document's initial observation time and
leave the cursor unchanged.
