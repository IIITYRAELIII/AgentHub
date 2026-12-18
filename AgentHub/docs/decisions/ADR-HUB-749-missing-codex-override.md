# ADR-HUB-749 — Recover startup from a missing Codex override

## Context

A path in `codexExecutable` can point into a versioned VS Code extension
directory. External installation may remove that directory. The old path
then prevents startup even with a trusted Codex already installed.

## Decision

The executable owner treats ENOENT or ENOTDIR for the explicit Windows path
as permission to run its existing installed-candidate selection. A recorded
last-known-good still has to pass fresh verification. When that record is
unavailable, discovery uses the existing pin, verification and compatibility
policy. Recovery does not change the user's configuration, start background
checks or fetch packages.

The same check is used on a spawn ENOENT for the selected manual file, because
the spawn error alone can also indicate a missing working directory. The
lifecycle's existing bounded startup retry is the only retry added to this
path. The configured executable again takes priority if restored.

Private runtime diagnostics expose the missing override alongside the selected
and initialized identities. With no eligible installation, startup reports
the missing path, selection failure and the configuration field to correct.
