# ADR-0130 — Bind Android installation and preserve an old-client bootstrap

Date: 2026-10-22

## Context

HUB-236 reports repeated `INSTALL_FAILED_ABORTED: Permission denied` after a
user-labelled «Установить без проверки» dialog. Confirmed device: POCO X6 5G,
Android 16. That string is passed from PackageInstaller to the old receiver;
the preceding OEM dialog, installed app version/signer and exact rejection
reason remain unavailable. Model, VPN indicator or storage capacity cannot
establish causality.

Independent source defects make the current flow unsafe to retry or diagnose:
no durable session/result binding, Activity-local source-permission continuation,
background confirmation launch from the receiver, discarded check errors, and
an automatic file-installer fallback on any session exception, including an
ambiguous commit. These defects are corrected without asserting that any one is
the proven OEM cause. Android permits silent self-update in eligible cases;
`USER_ACTION_NOT_REQUIRED` is not itself evidence of a permission defect.

## Decision

Keep the existing update channel, package and signing identity. Introduce one
bounded private install receipt and bind the platform callback before commit.
Project system confirmation from a foreground Activity or scoped notification.
If notification permission is denied, foreground confirmation still works;
losing that confirmation after process death is explicit and fails closed.
Only an explicit action may cancel the owned unfinished session. A potentially
committed install still needs its original terminal callback.

Never dispatch a second installer from a catch or absence inference. A known
terminal failure permits an explicit same-artifact system installer route.
Its deprecated `ACTION_INSTALL_PACKAGE` API is confined to that compatibility
boundary and requests a result; it is not the primary installer. Remove this
route only after verified OEM session behavior and migration of old clients.

Offer an already-installed old client a separately delivered, signed newer APK
for ordinary in-place installation. This breaks the updater-needs-an-update
cycle while retaining application data and enrollment. The APK must retain the
existing signer; a conflict stops the procedure rather than suggesting data
deletion or a protection bypass.

## Consequences

Activity teardown settles only install execution tokens positively returned
unstarted by its executor, against their exact unchanged admission receipts.
Atomic execution/cancellation excludes active or possibly committed work; a
missing session is not cancellation authority. Rejected submission uses the
same never-started boundary. Repeated explicit source-permission continuation
reopens settings with the same UUID and unchanged normal/external mode.

Structured operation/session/API/stage/status diagnostics replace raw OEM toasts.
The old callback remains historical; no fabricated binding is made for it.
JVM tests cover receipt and artifact policy, not actual Android/OEM lifecycle.
The retained server APK's certificate can be compared to the candidate; the
phone's installed identity and actual successful update still require device
evidence. Source approval is not incident closure or installed acceptance.

Primary API references: [PackageInstaller](https://developer.android.com/reference/android/content/pm/PackageInstaller),
[Session](https://developer.android.com/reference/android/content/pm/PackageInstaller.Session),
[SessionParams](https://developer.android.com/reference/android/content/pm/PackageInstaller.SessionParams),
[secure file sharing](https://developer.android.com/training/secure-file-sharing/share-file).
