# ADR-HUB-593: Source-only Task trees

Sparse checkout did not remove the root CHANGELOG from Git. New Agent Hub Task
branches now share a deterministic source commit in the existing repository. Its
parent and the Claim base remain the agreed main. Its tree omits only the root
CHANGELOG, the application package version and the two application version
entries in the npm lock. Other version references are dependency data.

Claim, Integrate and Accept generate the same projection commit bytes even
when the Git transport discards author and date environment variables.
The commit encoding preserves the original projection OID.

The native merge reads the common ancestor's metadata when building Git's
source input so removal of release fields in the Task does not delete release
fields in its destination. The resulting merge has the actual Task commit as
its second parent. Conflict recovery and verification bind that same parent
and recompute the source input. The destination owns its version and notes.
Historical branches without the source projection remain readable with their
original metadata checks. For a known source-only result, restoring any\nrelease field or root CHANGELOG refuses composition. There is no rewrite of a historical Task result.

PreRelease and its installer remain versioned. The release manager's existing
version and notes preparation uses the composed tree, with the selected source
and publisher metadata separately proved. A local branch build uses the agreed
version of the projection's agreed main parent only in its private build checkout and restores those files before
checking its exact source again.
