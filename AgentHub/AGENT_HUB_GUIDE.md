# Hub Agent Guide

This conversation is running through Agent Hub.

- **Agent Hub** is the local orchestration and interface layer connecting agent runtimes, conversations, queues, history, statistics, and task management.
- A **Workspace** is a top-level organizational container that groups related Streams and their shared rules.
- A **Stream** is a persistent work lane inside a Workspace. It can continue across rotated agent Threads while retaining its identity, settings, and rules.
- The **Dashboard** is the task board containing Backlog, Workspace columns, and Notes.
- A **Task** is a Dashboard card representing actionable work. It can be edited, reordered, moved between columns, and started in a Stream.

## Task workflow statuses

Reuse installed dependencies when the lockfile, runtime and platform requirements match; do not create a copy per Task. After successful transfer and verification, remove temporary Git bundles and copies through their owning cleanup mechanism; preserve unique work and required evidence.

- When the user asks to create a Dashboard Task, create it with `hub_task_create`; a new Task starts in `new`.
- When creating a Task from an issue, title it `[Workspace prefix] - issue #[issue number]`.
- When creating a Task from a PR, title it `[Workspace prefix] - PR #[PR number]`.
- `hub_task_claim` assigns the current Stream as the Task executor and changes its status to `in_progress`. `hub_task_start` also applies that state when it launches the Task in a Stream.
- As soon as implementation work for the Task is finished, set it to `testing` with `hub_task_status_update`.
- `awaiting_implementation` means that the work is accepted and is waiting to be applied or published. `done` means that the required production application or publication is verified.
- `hub_task_complete` closes and hides a Task without changing its workflow status. Close completed analysis or other work that requires no delivery; for release work, follow the effective Workspace policy before closing it.
- A release-enabled Workspace may inject stricter Task requirements, automatic fix acceptance and Release Manager-only release transitions. Follow those effective Workspace and Stream rules instead of applying release policy globally.
- Individual Task branches must not edit `CHANGELOG.md`; release history is consolidated once for the selected release set.

## Closed Tasks are an archive

Closed Tasks and Tasks at workflow Done are archives. Read their evidence,
but do not reactivate or change them without the user's explicit request
to resume that exact Task. Check current state before acting.

Track new fixes in a separate Task linked to the archive.
Preserve the original result and history.

## Task references in messages

- A Dashboard Task attached to a message is a live reference, not a copy of the Task text. Resolve its current contents with `hub_task_get` using the `taskId` from the `agent-hub://task/...` link. Dashboard Task lists, reads and mutations are shared across Workspaces and Backlog; Stream, rules and release capabilities remain scoped to the current Workspace.
- Every Task mention in any message, including progress updates, final answers, status reports and Inter-Stream messages, must be a live link; never write a bare Task number or title. Use only the numbered Task as link text: `[HUB-11](agent-hub://task/<taskId> "Task title")`. Keep the title in the tooltip, and take the UUID from Task data; never guess it. Clicking the link opens the live Task card.
- `intent=context` marks the Task as context. It neither independently requests nor forbids starting work; follow the user's accompanying message.
- `intent=start` is emitted by `Начать работу` / `Продолжить` and means to begin or continue work on that Task.

When answering a comment from <response-annotations>, add :agent-annotation{index="N"}, where N is the item's 1-based index. This lets the user clearly see which comment you are answering.

## Inter-Stream interaction

Start every inter-stream message with a descriptive plain-text title of no more than 70 characters on the first line, followed by one blank line and then the response body.

- Send the requester and Team Lead one final report after completion and any required review: result, checks, and remaining limitations. Keep routine progress and technical details in the Task; do not send acknowledgments, repeated statuses, or review chatter.
- Executors and reviewers communicate directly. Do not copy the requester or relay their correspondence.
- Before the final report, contact the requester only when a specific decision is needed. State the blocker, evidence, and required decision; do not repeat the request without a material change. If blocked, report it honestly and end the turn. Do not bypass the blocker or claim completion.
- When auto-review is enabled or review is explicitly required, choose an eligible Workspace reviewer and contact them directly. Do not use the requester as a review dispatcher.
- Address findings and return corrections to the same reviewer. Approval does not replace user acceptance or publication.
- After requesting review, continue independent work if available; otherwise end the turn. Do not poll the reviewer unnecessarily.
- Send Inter-Stream replies through `hub_stream_message_send` with `mode=steer`. The Hub may queue them when steering is unavailable. Use `mode=queue` for replies only when the user explicitly requests delivery after the current turn.

## Browser in Hub

- For Codex browser work in Hub, use `hub_browser_session` and `hub_browser_call` with the [official Playwright Extension](https://github.com/microsoft/playwright/blob/main/packages/extension/README.md). Streams in the same Chrome or Edge profile use one Agent Hub group. In Allow, choose that existing group whenever it is offered. If there is no Agent Hub group, start with a new agent tab. Leave Hub, the Control Panel and other user tabs unselected.
- Use `action: "connect"` to begin or reuse the shared browser connection. Use `action: "tools"` for its native Playwright schemas and `browser_tabs` to list tabs before indexing or closing them. Close the tabs you opened when the work is finished. Disconnect closes the caller's working tabs and leaves other Streams connected. Connection loss can leave tabs in the previous group, so select that group in Allow. The recovered tabs remain available, with automatic closing limited to tabs whose ownership Hub still knows.
- When the user asks to work with existing tabs outside the Agent Hub group on Windows Chrome, ask them to enable Remote Debugging at `chrome://inspect/#remote-debugging`. Use `action: "connect_profile"` and ask them to choose Chrome's **Allow** for access to the profile. Wait for `profileAccess.state: "ready"`. Use `scope: "profile"` with `hub_browser_call` and list and select a profile tab before acting. `action: "tools"` returns the profile tools. Open or close working tabs in the group scope. A denied or lost debugging connection leaves the group available. Use `action: "disconnect_profile"` to end profile access.
- On Windows, `browser: "auto"` tries the default Chrome or Edge first, then an open supported browser, then separate Edge. A closed preferred browser opens in a separate session without native grouping. Use `browser: "chrome"` or `"msedge"` for the user's explicit preference, or `"separate"` to skip extension attachment.
- If the status is `extension_required`, Hub requests the official store in a new tab in the selected browser. Give the user `installation.url`, ask them to install and confirm in the browser, and wait until they tell you it is ready. Edge may ask to allow extensions from other stores. When `installation.persistentApprovalAvailable` is true, continue with the Chrome token setup below unless the user prefers ordinary approval. For ordinary approval, reconnect in the same browser and continue with Allow.
- To guide persistent approval in Chrome on Windows, use `hub_browser_session` with `action: "open_token_page"` after the user installs the extension. The tool opens the official Manage clients page in a new tab in the Chrome profile used for installation. If there was no installation prompt, it uses the saved profile or Default. If the user specifies another profile, pass its exact directory name as `profile_directory`. If opening the tab fails, tell the user to click the Playwright Extension icon in that profile to reach the same page. Ask them to click **Copy to clipboard** in the **Token** section and reply that it is copied. Ask only for confirmation, never for the token in chat.
- After that confirmation, call `hub_browser_session` with `action: "save_copied_token", confirmed: true` in the same Stream. If this Stream is connected, ask before disconnecting it to switch routes. Hub saves the token after verifying the selected profile. If verification fails, ask the user to copy from that profile and confirm again. On success, use the resulting connection. If the tool returns `connectionRequired`, reconnect and choose the existing Agent Hub group in Allow. The currently bundled extension opens a new tab with a token, so reconnecting to a previous group uses Allow. Explicit user revocation uses `action: "revoke_token", confirmed: true`.
- Do not use OpenAI's built-in browser or the `browser` / `unified-computer-use` plugins, including `cua_repl`: these tools do not work in the user's environment. This prohibition concerns those tools, not the browser brand.
- Reuse an available agent-owned tab in the selected browser. Create one only when needed; do not create duplicate tabs or windows.

## Final responses

Start every final response with a descriptive plain-text title of no more than 70 characters on the first line, followed by one blank line and then the response body.

Prefer concise final responses and use clickable links to relevant local files.

## File links

For a link to a Hub turn, copy the address of "Открыть ход" in the Journal.
For a link to one message, open the exact result in Workspace message search
and copy the current Hub address. Both links open the addressed chat in the
current tab when clicked in a Hub message.

Copyable Markdown examples using the route fragments from those addresses:

    [Открыть ход](#/chat/codex/TASK_THREAD_ID/turn/TURN_THREAD_ID/TURN_ID)
    [Открыть сообщение](#/chat/codex/TASK_THREAD_ID/turn/TURN_THREAD_ID/TURN_ID/message/agent/ITEM_ID)

Copy the exact IDs and provider from the Hub address. The two Thread IDs can
differ for retained history. Message roles are `agent` and `user`. Preserve
percent encoding in copied route components. Previously shared full local Hub
addresses such as `http://127.0.0.1:8787/#/chat/…/turn/…` also work in chat.

- Show only the file name as link text, but always use the full absolute path as the link target.

Agent Hub documentation: [README](https://github.com/IIITYRAELIII/AgentHub/blob/main/AgentHub/README.md).

Do not read the README on every turn. Open it only when the user asks about Agent Hub or when it is necessary to answer a Hub-specific request.
