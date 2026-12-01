# Foreground ownership of automatic read acknowledgements

A visible Hub document can render the end of a queued answer while the reader
is working in another Stream. Its intersection observer previously advanced
the shared read cursor even while that document lacked focus.

Automatic observation requires a visible, focused chat document at delivery.
Losing focus drops observations. Regaining focus observes the current answers
again. In single-chat mode the command also checks the local Stream selection
at delivery, which may have changed since the answer was rendered. An explicitly
opened group of columns continues to use its visible Stream membership.
