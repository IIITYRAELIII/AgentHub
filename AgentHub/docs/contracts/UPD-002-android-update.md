# UPD-002 — Bound Android in-place update installation

## Identity and owner

`UpdateInstaller` owns one private durable `UpdateInstallState`. Identity is
operation UUID + package `app.agenthub.mobile` + versionCode + byte length +
SHA-256; a session ID is attached before commit. MainActivity projects the
receipt and requests explicit actions. UpdateInstallReceiver delivers only the
original action/data/operation/session-bound platform callback to this owner.
It does not independently launch an Activity or infer an outcome from a toast.

## Invariants

- Download remains authenticated, HTTPS/same-origin, without redirects, bounded
  to 100 MiB, declared size and SHA-256. The manifest must pass the existing
  `MobileVersion` policy (strictly increasing versionCode and no semantic
  downgrade, with the legacy calendar-to-SemVer transition). Before each
  installer dispatch, the private canonical file, digest, package, strictly
  newer version and exact current signer set are checked. Signing rotation is
  not implicitly accepted.
  Android still performs its own signature, source-permission and security checks.
- The receipt is synchronously persisted before session creation/commit or
  external dispatch. Failure to persist refuses further effects. No raw OEM
  status message, URLs, credentials, enrollment or chat payload is retained in
  diagnostics. Numeric status/legacy status and bounded allowlisted install code
  describe observations, not an inferred cause.
- Android 12+ silent self-update remains a request, not a guaranteed entitlement.
  User-action callbacks are persisted before presentation. Only a visible
  Activity or explicit notification click opens the platform confirmation.
  Optional notification permission is independent of source-install permission.
  A missing confirmation after process recreation does not authorize re-commit.
- Terminal success/failure absorbs late pending/duplicate callbacks. Foreign
  operation/session callbacks cannot alter the receipt. Activity recreation,
  unknown-source settings and callback delivery reuse the same operation ID.
  UI actions carry the displayed operation ID; a stale dialog cannot install or
  request permission for a newer operation that has replaced its receipt.
  Repeated explicit permission continuation preserves that ID and normal/external
  mode, can reopen settings after denial/recreation, and dispatches only after
  the source permission is actually granted. Foreground resume rechecks the
  durable PERMISSION receipt if Android returned the settings result while
  the Activity was paused. Denial still permits reopening settings.
- A commit exception, missing session, Activity closure or timeout cannot prove
  failure. UNKNOWN blocks a second installer; no automatic session re-commit,
  automatic external fallback or retry loop exists. After process replacement,
  the actual installed own-package version can establish success.
- Rejected execution or an install execution token returned unstarted by the
  Activity executor can positively establish pre-dispatch cancellation. The
  token atomically excludes later execution; only its exact unchanged durable
  admission may be settled as never started. Active/finished work is excluded.
  Activity closure or session=-1 alone never provides this authority. Accepted
  queued work cannot disappear at teardown without this owner's receipt handling.
- Before commit, a failed preparation can abandon its owned staging session.
  Explicit cancellation of a possibly committed session waits for its original
  callback; absence from the session list is not a terminal receipt. The app
  never abandons another installer's session or uninstalls the application.
- Only after a known terminal failure may an explicit user choice open the same
  reverified APK using the system file installer and temporary content-URI read
  grant/ClipData. That compatibility route is not a silent catch fallback.
  An observed failure before calling the system installer permits another
  explicit attempt for the same APK. A possibly launched installer with a
  missing or ambiguous result remains UNKNOWN. The route can be removed
  after affected OEM session flow and old-client migration are verified.
- App data, server/device preferences, Keystore and enrollment are untouched.
  Safe old-client bootstrap is an in-place same-package/same-signer/newer APK
  installation through Android's ordinary installer. A signer conflict never
  authorizes uninstall, data clear or disabling security checks.

## Evidence and limits

The Android install behavior and recovery tests execute production Java receipt,
artifact and dispatch gates on JDK 17. The Android version policy test checks
calendar-to-SemVer and downgrade cases. Android API 36 compilation and APK
signature checks are separate evidence. They do not simulate the affected
POCO/Android 16 phone.
Actual install, source permission, OEM confirmation, background/process death,
external installer and preserved enrollment require device evidence. A raw
`INSTALL_FAILED_ABORTED: Permission denied` message alone proves none of those
specific causes. Legacy callbacks without the new binding are not guessed into
a new operation. See [ADR-HUB-236](../decisions/ADR-HUB-236-android-install-operation-and-bootstrap.md).
