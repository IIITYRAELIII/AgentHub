# ADR-HUB-836 — Minimum visible Workspaces per folder

## Decision

Dialogs shows every Workspace with a running turn or a Stream in Recent and
fills the compact folder to its configured minimum in the current relevance
order. A minimum of 0 can leave the compact list empty. The expand control
reveals every member whenever the compact list hides any.

The existing folder editor saves the minimum with the folder metadata under the
same identity, expected revision, transaction and receipt. The field accepts
nonnegative integers in the exact storage range and clearing it resets to 3.
Updates that omit the field preserve its current value.

## Upgrade

Schema 18 adds the field with default 3 while retaining folder identities and
revisions. The existing catalog includes the value, and the Workspace source
revision observes changes to the field. Read-only catalogs on the previous
schema and clients reading snapshots that omit the field use 3.
The read-only SQL fallback can be removed once every supported read-only
catalog has schema 18 or newer. Clients can drop the omitted-field fallback
when all supported catalog producers include the field.
