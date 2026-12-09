# ADR-HUB-676 — OpenCode 2.4.5 in the shared Hub turn lifecycle

## Decision

Hub keeps the existing provider-independent run admission, queue, identity,
attachment preparation and terminal commit. The provider adapter selects the
OpenCode wire protocol only after verifying the configured Windows x64 binary.
For 2.4.5 it speaks V2. The 1.17.13 transport remains available for explicitly
configured old installations. Remove it when supported installations have moved
to V2 and the old runtime is no longer an operational rollback target.

OpenCode V2 stores a single named Hub instruction entry per session. Hub refreshes
that entry before admitting a new turn, independently of the prompt and tool
payload. The entry contains the current resolved Hub instruction layers. V2 can
retain earlier developer-role instruction updates in native history. It sends a
replacement update when the value changes. The session itself scopes both the
rules and the OpenCode agent and model variant.

A regular message has a stable native user ID derived from its session and
original Hub message ID. A clarification has a different stable ID tied to the
exact original Hub turn. It uses V2 steer with automatic resume disabled. While
the turn runs, native OpenCode can consume it at a model-step boundary. Hub
acknowledges exact projected input inside that original turn. On a confirmed
admission followed by idle, Hub removes that exact pending inbox item and verifies
absence before reporting no delivery. Ambiguous transport outcomes retain the
existing durable Hub reconciliation state. A late ordinary prompt receipt or
terminal is read against the original V2 user ID, without issuing another
prompt. A failed local terminal write retains the confirmed terminal and
allows one write at a time under that original owner. A confirmed terminal
uses local persistence after a credential change retires its connection.
A reopened adapter
provides evidence only for an addressed command.
Invalid attachments leave the same input pending with the known reason.
The existing after-turn wake reads fresh OpenCode activity after the exact
terminal is durable and Hub has released admission. A still-open projection
writer does not occupy the provider slot. Native external work keeps the queue blocked;
the existing command trace records the native activity read with the queued
command ID.

OpenCode V1 and V2 discover tools from the same Hub MCP catalog as other
managed providers. The private loopback bridge removes the context token
argument from the native schemas. Hub supplies that token only after exact
Stream, session, turn, assistant item, native call ID and argument validation.
A repeated delivery of the same active native call joins its original dispatch.
Hub tool authorization and durable mutation receipts use the normal MCP handler.
The V2 plugin is release-owned and strips private server and provider
environment values before ordinary shell execution. A fresh managed V2 turn
requires the module to be active in that working directory.

An active V2 Task Claim records the issued worktree in the existing turn
binding. The private native plugin answers `external_directory` requests
from that committed binding, limited to the eligible native turn and the
issued worktree. The agent uses the worktree for absolute tool paths and shell
`workdir`. The Claim has no separate provider write; native session ID,
Location, run and message routing are unchanged. The V1 transport keeps the
legacy handoff for a worktree outside the native project until V1 support is
retired.

The OpenCode selector measures the menu's natural width, caps it to the
viewport, and wraps labels only when the available width runs out. The
selected value also wraps in its fixed settings column. Catalog sorting and
model IDs remain independent of menu geometry.

## Upgrade and verification

The Hub install button writes a relative path under
`toolchains/opencode/<version>/opencode.exe` to identify a managed installation.
Each Hub release selects the managed version, archive length, and SHA-256
checksums for the official ZIP and its executable in `opencode-release.mjs`.
The recipient installer uses the incoming runtime's pin before switching the
Hub pointer. A retained relative path therefore also works after rollback.
An external configured executable remains an explicit choice.

The first release with the new installer keeps OpenCode 2.4.5 so a predecessor's
Hub-hosted stopped handoff can install it with the existing binary. Later pin
changes use the new handoff, which selects the incoming manager even after
the verified package tree has already moved. The public recipient installer
already loads the incoming manager and supports a direct update from earlier
versions.

The 2.4.5 OpenCode data lives in a versioned private directory under the Hub
OpenCode profile. On first startup Hub uses SQLite backup to seed the new
database atomically from the 1.17.13 database if present. The old database stays
available to the old runtime. Native OpenCode migrates the copied history and
Hub waits for its terminal migration proof. Existing session IDs are preserved.
The Hub credential vault, monthly budgets and usage database remain shared. New
native conversation history belongs to V2 after the upgrade.

For a local test install the official Windows x64 binary and set its path via
the existing OpenCode config. The test binary can be selected independently
with AGENT_HUB_TEST_OPENCODE_V2_EXECUTABLE. Run the normal OpenCode E2E file with
the old binary also configured to exercise forward session migration.

Applies to TURN-001, MSG-001, MSG-002, USG-001, UI-001, SYS-001 and REL-001.
