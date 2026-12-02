# Restart Manager changing-count negotiation

The authorized outside observer failed before any lifecycle mutation when the
second `RmGetList` returned234. The process list grew after the null-buffer sizing
call. Microsoft documents234 as an insufficient buffer, not process absence:
https://learn.microsoft.com/en-us/windows/win32/api/restartmanager/nf-restartmanager-rmgetlist

The existing native owner now negotiates within the same Restart Manager session.
Each234 allocates exactly its newly required capacity; only a successful response's
filled count is consumed. Invalid counts and every other native error refuse.
There is no sleep, attempt count, operational replay or new absence fallback.
The existing Node probe's five-second deadline is unchanged and still bounds
startup, PowerShell, enumeration and CIM ancestry. One monotonic script clock,
started before compilation, additionally fences the cooperative native loop at
five seconds; it is not renewed by resizing and cannot extend the parent bound.
No promise that a blocking native call can be preempted by managed code is made.

Every successfully acquired session reaches `RmEndSession` in finally on managed
success or exception, including cooperative deadline expiry. Failed start has no
session to end. End errors refuse; combined query/cleanup failures retain both
causes. Abrupt process termination cannot execute managed finally; the existing
outer deadline remains fail-closed, never an empty process snapshot.

A narrow native API/clock port exposes this same algorithm to deterministic
behavioral tests, with no second enumeration implementation. Tests compile the
actual production Add-Type definition with controlled native ports; they do not
assert source formatting. A real read-only own-file Win32 control exercises the
unchanged `readWindowsRolloutProcesses` spawn port and finds its own held handle.
Existing external/UNKNOWN and fresh provider/native activity guards remain.

An outside operator can substitute only the reviewed private PowerShell path via
the existing spawnImpl port. This is the same native Restart Manager authority,
not a caller-provided process list. It grants no old-run cancel/Stop, provider
input, restart/installer, SQL/ref update, UNKNOWN settlement or runtime adoption.
Installed immutable AAC/prepared bytes and all prior originals remain untouched.
