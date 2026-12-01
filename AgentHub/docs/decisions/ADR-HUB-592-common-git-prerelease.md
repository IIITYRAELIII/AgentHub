# ADR-HUB-592 — PreRelease in the registered Git repository

## Decision

The Task integration owner admits migration separately from Accept. Its
read-only preview captures the exact existing PreRelease, including amendments
made after the checkpoint, together with the old manifest, checkpoint and
journal digests. Both the prepared revision and the agreed main must be
ancestors. The existing selected-content verifier checks all accepted results
against the transferred tree. Neither the committed dev tree nor a branch
name by itself proves the accepted composition.

The verified ordered preparation establishes the historical base for
retained-content replay, even when the amended head already contains the
selected result. This lets the owner validate the selected delta without
reintroducing inherited content retired by a later commit. Migration may
also record an explicit agreement on the exact local and remote main. This
receipt authorizes new Accept history checks at the agreed main and retains
the earlier publication and ordered preparation as separate evidence.

The same owner persists the original migration intent before allocating the
shared checkout. It imports the exact committed PreRelease closure into the
registered common directory, verifies it, and creates the canonical and
retained refs by Git comparison. Worktree ownership binds the physical Git
directory, backlink, expected Hub path and lock reason. Only the completed
receipt switches the active location. The old checkout and evidence are
retained as historical artifacts.

Subsequent Accept operations use the current shared PreRelease, with the
original Test result as the right parent when a merge is necessary. A prepared
append binds that exact merge and the continued presence of the prior selection.
The existing Git promotion and Task CAS remain the owners of the outcome.

The exact successful Integrate receipt authorizes a Task result independently
of its current branch. First-parent history remains a compatibility proof for
pre-receipt results. An ordinary append derives its base and selection from the
current confirmed PreRelease and its durable manifest. The owner reuses the
proven tree when the append touches none of the retained paths and uses native
content proof for overlaps. This keeps the normal path independent of the
primary checkout, installed runtime, and publication service. Adoption,
historical metadata and releases keep their dedicated authority checks.
An interruption retains the same prepared target, manifest and original ID.

The release build uses an immutable SHA ref and a separate detached worktree
with the same common directory. It cannot attach the release worktree to main
or change the registered primary's index or files. The existing publication and
installation steps continue to be explicitly authorized. Manual delivery
verifies the pinned build worktree against exact local and remote main. Local
main alignment is a distinct step from preparing a release and must respect
the participant working directory.

The previous standalone decision remains applicable to historical checkouts
and to repositories that have not completed migration. Existing raw rules are
authored content and must be checked for obsolete restrictions before an
operator switches a Workspace.
