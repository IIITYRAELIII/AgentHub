# ADR-HUB-588: Task integration and runtime verification

A successful Task Test records the exact Git result integrated into dev. Await
composes the accepted Task results into PreRelease. These transitions finish
when their existing Git and receipt owners finish.

To verify an installed change, check the local Hub's readiness and installed
source identity, then exercise the affected behavior on that instance.
Publication keeps its independently pinned validation and acceptance owners.
