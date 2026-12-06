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

A v1 reply or an earlier v2 reply alone cannot prove this invariant. Both
2.1.26 and the unfenced protocol 2 predecessor can start a manual maintenance
operation outside their installer message gate. Their ordinary shutdown also
calls provider shutdown hooks before draining writers. Calling that shutdown
between a read-only idle observation and the stop could interrupt new work.

For an interactive first upgrade, continue in the same invocation using the
existing installer worker and maintenance original. Prompt only after exact
package preflight and retention of the old Host and Node handles. The
operator finishes work, stops Hub normally, and confirms after the stop.
The current revision and request digest bind the confirmation. The worker
requires both original handles to signal and checks again for a live writer
before the owner's stopped-only CAS. This path grants no native stop authority
for the old processes. Apply and checked Ready, including recovery, use the
same verified package path as guarded wait. Noninteractive wait requires the
automatic fence. A deliberate force request remains available.
Remove the interactive bridge when supported predecessor runtimes all provide
the common drain fence.

After confirmed retirement, recovery may preserve a separately verified
prior Ready or inspect for an absent writer. It cannot adopt an externally
started Host as a recovery stop target. An unproved outcome stays UNKNOWN
under its original operation ID.
