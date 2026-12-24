# Read-only answer cards in chat history

The delivery ledger and the provider keep their existing text. For user
messages carrying the exact answer identity, the client requests saved
forms in small batches through the Desktop read router. The question store
owns these forms, including the answers frozen before intake. An indexed
read matches the destination of the reply even after Thread rotation.
Pending and dismissed questions have no answer presentation.

Render the result in the article that requested it, including in retained
turns. Share Markdown and folding with the live dialog. Use static choices
and show comments under the corresponding body or question. An empty
selection stays unanswered. The history view has no submit, retry, edit
or commenting controls. Loss of the store leaves the text projection usable.

The submitted answer carries an option index or explicit null for free
entry in the same frozen JSON as the values. Both retry and history use
this metadata to distinguish identical labels. The agent still receives
only the answer text and any comments. Old clients and records lacking
origin retain the first matching label convention until they are retired.
