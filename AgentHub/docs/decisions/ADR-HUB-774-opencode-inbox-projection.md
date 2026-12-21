# ADR-HUB-774 — Show a confirmed OpenCode clarification in its turn

OpenCode can accept an input into its inbox while a tool is still running.
The model receives it at the next step. Waiting to show the input until
that step makes an already confirmed send appear stuck for the remaining
duration of the tool.

Project a waiting message in the exact active run and turn once the existing
deferred input owner has saved the exact inbox receipt. Use the original
client and native message IDs in the live projection. Its waiting status
distinguishes an inbox receipt from application; native user history replaces
the projection by the same identities. Hide the queue card only while the
input is represented in the live turn or native proof has settled it.

The retained queue record still owns retries, Stop, and reconciliation.
Unknown delivery cannot create a waiting message. A proven refusal or stop
removes the unapplied live projection and exposes the existing queue decision.
The waiting representation is never copied to terminal history. Snapshots
without the inbox proof continue to display the queue card until either
exact proof or the native user row is available.
