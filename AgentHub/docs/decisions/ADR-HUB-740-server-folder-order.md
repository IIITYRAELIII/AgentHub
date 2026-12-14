# ADR-HUB-740 — Shared Workspace folder order

## Decision

The Workspace catalog stores the placement list and its generation as one
record in its existing metadata table. A placement contains a stable folder ID
and the number of standalone Workspace rows before that folder. Array order
breaks ties. The existing catalog snapshot delivers it to Dialogs and
Dashboard. Clients still rank standalone Workspace rows from activity.

The existing checked folder command admits one reorder for a catalog revision.
It validates the live folder IDs and commits the list and receipt in the
existing transaction. A stale revision requires a new explicit drag. A lost
response uses the existing addressed receipt readback. Renaming a folder
retains its slot. Deleted IDs cannot inherit a position through name reuse.

## Upgrade

An absent database record means the common default placement. Older clients
ignore the additive snapshot field. New clients use the default and disable
reorder when an older server omits the field. The previous browser preference
has no shared version or owner, so upgraded clients ignore it in every state.
The first explicit drop writes the common server order. Expanded member lists
remain independent client preferences.
