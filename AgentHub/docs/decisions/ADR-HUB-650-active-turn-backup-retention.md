# ADR-HUB-650 — Backup retention during ordinary turns

An ordinary turn uses the running runtime and its data. It does not own sealed
obsolete update backups or disposed installer copies. The existing background
scheduler allows their owner to work during ordinary turns after Ready. Other
owners remain subject to the existing busy gate; the scheduler preserves their
pending originals and discovery position until they can run. Explicit approved
passes retain their busy check before each native deletion, including when a
turn starts after the pass began.

Keep the same retention lease, original child and bounded passes. A copy still
needs the existing settled original, recovery protection and exact physical proof.
Installer storage still requires proof of worker retirement and custody. Cutover
keeps its existing pre-admission check, and shutdown stops new effects and joins
the outstanding file operation before releasing the lease or closing stores.
After restart, the existing owner continues the same child.

The Windows/SQLite fixture holds an ordinary turn in the runtime run registry
during automatic physical removal, compares the retained copies and update
originals, and joins the same operation across a controlled stop. Fixture bytes
are not production disk reclamation.
