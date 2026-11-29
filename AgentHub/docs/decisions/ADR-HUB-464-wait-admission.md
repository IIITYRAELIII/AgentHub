# ADR-HUB-464: Keep user admission open while a restart waits

An autonomous wait original can exist while the previous Hub continues work
for minutes. Waiting alone must permit the ordinary user admission path.
The installer negotiates wait admission protocol 2 with the exact Ready
runtime and retains the selected capability in the original's binding.

The authenticated Desktop IPC asks the same runtime to claim an idle cutover.
Inside the SQLite mutation callback, the runtime checks its process identity
and the current run owner's active, unknown, maintenance and pending admission
state immediately before the original's revision-checked transition to
`installer-stopping`. SQLite contention repeats that check. A competing user
admission can proceed while the operation is still waiting. Once the original
is stopping, existing intake persists subsequent input in the durable queue.
An exact successful claim can be read back if its response was lost.

Before native retirement, refusal or cancellation settles the original
as refused and gives the live Hub a wake through its existing deferred-input
owner. Unavailable Desktop IPC leaves the existing queue retry path available.
The external installer still owns exact native-process verification,
retirement, installation, rollback and Ready verification. Force is unchanged.

The original protocol 1 drain remains for old participants. A new runtime
treats originals without the negotiated binding as protocol 1, and a new
installer uses the existing protocol 1 drain when the runtime lacks protocol 2.
Retire this path when neither protocol 1 installers nor runtimes are supported
for updates.
