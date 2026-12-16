# ADR-HUB-691 вЂ” Managed Windows provider CLI updates

Status: Superseded by [Manual provider CLI updates](ADR-HUB-691-manual-provider-cli-updates.md)

## Decision

Codex stages the official Windows x64 standalone package from OpenAI's stable
release channel. UPD-001 owns selection, the compatibility canary, custody,
transport activation and model catalog refresh. If a standalone candidate is
at least as new as the last good identity, it takes precedence over the existing
Desktop and VS Code candidates. An explicit executable or version pin continues
to govern selection. The former VS Code updater can be retired once the running
Hub reports a verified standalone App Server and its catalog refresh succeeds.

Claude Code uses the official Anthropic Windows manifest and the user's stable
or latest channel. Hub stages an exact signed executable and tests its CLI
interface in an isolated profile. Its existing invocation resolver selects the
prepared executable after the provider's runs finish. The observed installed
source remains available as a fallback and remains in the external process
inventory after migration. An explicit command or arguments continue to govern
selection, and Claude's update opt-out is respected.

OpenCode updates only the versioned Windows installation originally managed by
Hub, unless automatic updates for that installation are disabled. The official
stable OpenCode v2 release supplies the archive checksum and the executable
must be signed by Anomaly. The provider reserves its existing reconnect boundary
after active turns, session creation and compaction give up admission. It
closes the old child before copying the private profile, then checks the exact
new child, migration and Hub plugin against the copy. A failed candidate leaves
the old profile as the selected profile and reconnects the old executable. A
successful candidate publishes an atomic executable and profile receipt together.
Explicit OpenCode paths continue using their existing fixed compatibility policy.
The current v2 protocol is the compatibility limit of automated selection.

Versioned installs allow active processes to keep their files. Staging and
publication are fenced by the provider lifecycle. Updates leave other extensions,
global PATH, vendor settings, personal profiles and account storage as they were.
