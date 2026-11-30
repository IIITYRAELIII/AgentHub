# ADR-HUB-583 — Bounded single-request uploads

Eight screenshots on build 29933570 required 48 origin upload requests and
took 10.2 seconds from submit to Hub acknowledgement. Indexed parts require
individual durable writes before separate final assembly.

The authenticated HTTP owner advertises a maximum of 4 MiB for the existing
single-request POST. It durably binds the full digest and expected part hashes,
writes and syncs one temporary file, publishes it atomically, and commits the
ready receipt under the same attempt. The receipt preserves 1 MiB part geometry
so a lost response can be reconciled by existing clients without sending bytes.
An interrupted write can resume through indexed parts, whose hashes must match
the durable binding. The client uses that path whenever status already reports
committed parts.

The bound keeps request buffering and client-side full hashing limited.
Current public Worker and VS Code pipe capabilities use indexed parts.
Clients treat older HTTP capabilities that omit the byte limit as single-part
support while such owners remain supported. Larger files use the existing
indexed transfer path.
