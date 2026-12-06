# ADR-HUB-674 — Require a drain fence for context maintenance

The legacy installer rejected otherwise compatible 2.1.26 and 2.1.31
packages based on file hashes. An idle observation also has a stronger
limitation. On exact 2.1.12 manual compaction can start after the last
closed-idle snapshot and before the original's stop CAS. It increases
maintenance activity without changing the original's revision. Earlier
protocol 2 runtimes have the same manual reservation path.

Replace the fingerprint with an authenticated capability for the common
context-maintenance reservation owner. The composed runtime declares
`maintenanceAdmissionProtocol: 1` alongside atomic `waitAdmissionProtocol: 2`.
Registry reservation checks the same durable stopping phase synchronously
before registering work, including manual compaction, rotation and automatic
maintenance. Already reserved work remains visible in the idle decision
until it settles. Once the live runtime closes admission through its exact
original's CAS, no later context reservation can reach its provider. The
standalone worker verifies that capability before creating a wait original.
Its native-stop checkpoint requires the protected idle proof at the exact
stopping revision. This uses the existing runtime and installer owners.

A v1 reply or an earlier v2 reply alone cannot prove this invariant. The
standalone wait refuses safely before admission on those installations,
without choosing force, irrespective of version or hash. Users can finish
work, stop Hub normally and install through the existing offline owner. The
next wait update uses the new fence. A deliberate force request remains
available and historical receipts retain their original semantics.

After confirmed retirement, recovery may preserve a separately verified
prior Ready or inspect for an absent writer. It cannot adopt an externally
started Host as a recovery stop target. An unproved outcome stays UNKNOWN
under its original operation ID.
