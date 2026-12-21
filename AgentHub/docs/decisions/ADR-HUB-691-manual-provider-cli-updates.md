# ADR-HUB-691 — Manual provider CLI updates

Status: Accepted

The rules for manual Accounts actions remain in effect. The two explicit
automatic triggers added later are described in [ADR-HUB-770](ADR-HUB-770-recommended-provider-cli.md).

The owner starts the metadata check and the installation separately in Accounts.
Checks use the existing official release sources and pin the exact asset metadata
until an installation is requested. A current result expires after 15 seconds.
Only the explicitly requested installation may stage and switch a provider.
One in-flight operation per provider waits for its existing idle boundary.
Shutdown aborts the operation and prevents late publication.

Every provider retains its existing signature, checksum and compatibility
checks. Codex preserves its App Server fence, rollback and post-switch model
refresh. Claude publishes the chosen executable in the same atomic step that
rechecks run admission. OpenCode checks the candidate on a copy of the current
profile and publishes the executable and profile together. Each receipt keeps
the two most recent previous executable versions. Failed candidates preserve
the active selection and previous backup records. Restoring a backup uses the
same activation boundary as installation.

Legacy automatic settings are ignored. The installer disables the old
Hub-created VS Code updater only when its scheduled action belongs to the
runtime being installed. The installed Hub also completes this migration before
provider startup if an older management window applied the package without it.
Both entry points use the same installation-scoped receipt and write it after
the migration succeeds. The startup compatibility path can be removed once
the supported installed management windows all perform the migration on apply.
Application installation no longer downloads a new OpenCode pin for an
existing installation.
