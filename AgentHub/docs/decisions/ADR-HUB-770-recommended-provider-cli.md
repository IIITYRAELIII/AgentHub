# ADR-HUB-770 - Install confirmed provider CLI versions

Status: Accepted

The release checkout records one exact confirmed version per provider in
`src/runtime/recommended-provider-cli-versions.mjs`. It is a runtime module
so the existing builder and import-closure verification include it without
requiring a matching update of the external installer tooling. Release
preparation may update those values after confirmation. There is no
programmable release approval gate or implicit reference to `latest`.

The installed runtime reconciles the selected release after startup, and only
with an actual predecessor. An older local panel can select the new body
without having to understand this reconciliation. Providers have independent
jobs and outcomes in the release receipt. An unfinished provider can retry on
the next startup of this release. Mandatory Hub dependency preparation and
Ready remain separate from optional provider updates. A working provider
switch waits behind its existing run and installer admission boundaries.

An absent executable has a separate first-use path. Codex uses trusted local
discovery before provisioning an exact package and running its normal canary.
Claude uses the same installer and atomic selection as its manual action.
OpenCode validates a new executable and a copy of the selected profile
together, even when an old server cannot be started. A usable explicit
config path or exact Codex pin remains authoritative. Proven missing
executables can use managed recovery without rewriting those fields.

Saved login recognition is read-only: Codex and Claude's saved login files
and OpenCode's saved account inventory remain available when a binary cannot
run. Unavailable credential stores yield no permission to install. No
account contents are present in the release receipt. An old installer whose
preflight knows only to refuse a missing recorded Codex continues to refuse;
the incoming installer can defer to its new runtime only when it can identify
recovery support and saved login.
