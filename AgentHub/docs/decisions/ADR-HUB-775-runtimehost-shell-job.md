# ADR-HUB-775 - Independent RuntimeHost when the desktop shell is in a Job

The installed Chromium shortcut and VS Code cold start share the same native
process creation code. Both could fail in desktop sessions whose verified
Explorer belonged to a Windows Job: `VerifyShellParent` rejected the parent
before Windows could apply the Job's policy. The shortcut logged the exception
and exited without a visible window or error.

Keep the pinned current desktop shell as the explicit parent and use the
requester's primary token. When the verified shell is in a Job, request
`CREATE_BREAKAWAY_FROM_JOB` and let Windows apply the Job's policy. Before
resuming, retain the existing kernel checks for actual child Job membership,
parent identity, and equivalent effective security context. Refusal resumes
no child and authorizes no other launch. A suspended child that fails validation
is joined through its original handle. The replacement's fresh Job and the
Chromium owner's per-installation Job are still assigned by their existing owners.

The interactive shortcut shows the launch cause and log location. When the
window worker exits before confirming an open, the shortcut retains its exit
code and reads the existing `last-failure.json` only for its own attempt.
An older worker can still open a window; without matching diagnostics an
early exit is reported by its observed code. VS Code
reports a definite native refusal through its existing launcher/health path
and limits automatic reattempts against the same executable. Those reports
do not claim a new runtime is ready and do not change or retire a current owner.
