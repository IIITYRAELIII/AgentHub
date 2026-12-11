# Whole-message reply in the existing composer context owner

Status: implemented for review; no publication authorization.

## Decision

Add a first ghost Reply action for exact-addressed ordinary user/parent-agent messages.
The existing composer annotations collection owns the single reply context, alongside
independent selected quotes. Version-3 source locators identify a whole message body:
Workspace and stable Stream, the existing provider/client message key, and SHA-256
of canonical version/identity/raw body. There is no fabricated rendered range.
Version-1 and version-2 selection contracts keep their existing meaning.

The locator/hash binds the full original body independently of its size. The
context record explicitly carries bodyPrefix (up to 4000 UTF-16 code units),
bodyLength (the captured canonical string.length), and isTruncated. It never
calls a prefix the original body or a selected quote. Prefix boundaries do not
split a surrogate pair. The composer still shows at most 240 normalized
characters and two visual lines, outside textarea/title/accessible name.

The serialization owner returns both the final prompt and its canonical context
items. It counts the complete final serialized UTF-16 string, including JSON
escapes, instructions, delimiters, selected quotes and typed request. Only reply
prefixes may shrink to the maximum safe size left within the existing 100000
limit. An identity-only overflow refuses explicitly before Thread creation,
upload or send. Selected quotes/request are not truncated and the global limit
is not widened. Receipts and queue restoration retain that same bounded record;
reserializing it cannot inflate the prefix. This corrects the demonstrated
100000-character source plus short reply rejection on the earlier Task result.

JSON payloads escape <, while structural tags stay literal. The UI and domain
codec adapters consume one complete JSON array with string/escape/nesting rules
before accepting its closing tag. Trailing values, unfinished JSON and glued
containers cannot supply context. Legacy malformed input retains only its old
readable request-only projection, never source/item authority. Valid legacy
unescaped containers remain readable. This fixes literal closing-marker source
loss and preserves existing protocol owner boundaries.

No new draft map, persistence key, message identity, queue, retry or recovery owner
is introduced. Existing draft normalization/storage, fingerprinting, durable receipt,
queue transfer and history retain the validated source. A reply alone is saved as
presentation context but cannot enable or submit Send. Scope mismatch or malformed
restored version-3 metadata keeps the draft and blocks submission until explicit
cancel/reselection. Intake rejects malformed or foreign-Stream reply locators.

Action creation captures source presentation and Workspace/Stream. Hash completion
is fenced by the existing Task identity/generation and selection owner, plus a
local replacement/cancel sequence. User typing during hashing is preserved. Source
navigation reuses exact history-turn navigation and source projection; body hash,
current navigation and connected DOM are checked before focus/highlight.

## UI and surfaces

Reuse the existing msg-actions/ghost primitive for Copy/Edit/Repeat/Reply, correcting
the old msg-copy selector mismatch. Mobile/narrow targets have a 44px minimum and
wrap. Preview is inside the composer immediately before composer-main. Native
buttons retain keyboard behavior; Escape yields to slash/popover/dialog owners.
Shared source/controller and command routing cover Web, WebView and Mobile.

## Evidence boundary

Focused Node/DOM and production command-owner tests cover semantics, not rendered
geometry or native touch/AT. Two inherited queue tests incidentally ran isolated
headless Edge during the first related run; they are disclosed separately and
are not the non-GUI review gate. No installed runtime, provider or publication
was changed. Actual visual/native input/installed WebView verification is not claimed.


A later projection regression demonstrated why the legacy display-only fallback
also requires the confirmed opening frame, not a stray closing tag plus request
heading. Both codec adapters gate structural parsing and request-only recovery on
a leading legacy opening container or generated service heading (outside a fenced
example). Unframed ordinary user text remains literal in the production UI/history
callers; no context authority is reconstructed from those literals.
