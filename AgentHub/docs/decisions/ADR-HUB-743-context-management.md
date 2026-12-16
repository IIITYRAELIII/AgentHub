# ADR-HUB-743 — Context Management

## Decision

Add folder rules and shared rule associations to the existing Workspace
catalog SQLite connection and mutation queue. Create their tables and
triggers additively at startup. Keep the old Workspace and Stream revision
tables, the Global instructions file and the root AGENTS.md file in place.
Resolve folder inheritance from the canonical membership at each new turn.
Folder display order and rule connection order are independent.

Add the optional Folder layer after Global in the canonical instruction
text from ADR-0075. Preserve the previous text when there are no effective
folder rules. Use the same composition and provider-specific text format for
preview, and generate the operational capability, run identity and transport
envelopes only on dispatch. AGENTS.md keeps its existing file lifecycle.

New context commands use the server's existing owner decision from ADR-HUB-683.
Local and paired direct HTTPS owners have the same access. Existing editor and
MCP commands retain their authorization.

Use stable library entries for release workflow, auto-review, Release Manager
and Team Lead. The same entries supply the text for the provider snapshot.
Workspace and Stream flags already stored by the catalog remain their direct
settings, and Folder flags use the existing connection table. Lower scopes
inherit enabled policy from their ancestors. Release workflow remains a
Workspace or Folder setting and Streams display its effective value.
User rule scope changes only remove confirmed direct connections. Inherited
text continues to flow from the original scope. Store the chosen scope and
detach the confirmed connections in the same catalog transaction.

## Verification

Check the retained data through cold reopen, folder rename and removal,
Workspace move, shared rule edit, and stale revision rejection. Compare the
preview text with Codex and Claude dispatch assembly and OpenCode system text,
including multiline Unicode. Exercise the actual context tab in desktop and
mobile browser layouts and verify owner decisions before command execution.

Applies to SYS-002 and UI-001.
