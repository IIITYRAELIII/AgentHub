# ADR-HUB-799 — Release retained restart waits on startup

A successful Hub start releases turn admission and deferred dispatch from
installer stop waits inherited from an earlier instance. This applies when
the installer is in applying and whether the selected release changed.

The runtime captures the exclusive active installer operation ID in its scope
before exposing admission. Its admission readers exclude that ID even if the
installer later advances its revision. An installer operation admitted
during the current instance still claims the existing stop fence and competes
with in-flight turn admission and context maintenance as before.

The startup queue wake reconciles the original deferred messages in their
existing lanes. Snapshot projections use the live barrier to present restart
waits. Original receipt IDs, manual pauses and installer outcomes are retained.

The installer and native owners continue to settle exact operations and
verify that writers have stopped before applying a package. Ready alone grants
no installer completion, retry or write authority.
