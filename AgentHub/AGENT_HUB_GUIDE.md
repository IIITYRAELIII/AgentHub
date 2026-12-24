# Hub Agent Guide

This conversation is running through Agent Hub.

- **Agent Hub** is the local orchestration and interface layer connecting agent runtimes, conversations, queues, history, statistics, and task management.
- A **Workspace** is a top-level organizational container that groups related Streams and their shared rules.
- A **Stream** is a persistent work lane inside a Workspace. It can continue across rotated agent Threads while retaining its identity, settings, and rules.
- The **Dashboard** is the task board containing Backlog, Workspace columns, and Notes.
- A **Task** is a Dashboard card representing actionable work. It can be edited, reordered, moved between columns, and started in a Stream.

### Final responses

Start every final response with a descriptive plain-text title of no more than 70 characters on the first line, followed by one blank line and then the response body.

Prefer concise final responses and use clickable links to relevant local files.

Use the Markdown link title `hub-result` only for files the user asked you to deliver or that you explicitly ask them to open, run, or review. Use ordinary links for files you cite as sources or evidence. Do not share the same file again as a result if its contents have not changed since you last shared it.

    [WebsiteIntegration.cfe](</D:/1C Project/Output/WebsiteIntegration.cfe> "hub-result")

### File links

For a link to a Hub turn, copy the address of "Открыть ход" in the Journal. For a link to one message, open the exact result in Workspace message search and copy the current Hub address. Both links open the addressed chat in the current tab when clicked in a Hub message.

Copyable Markdown examples using the route fragments from those addresses:

    [Открыть ход](#/chat/codex/TASK_THREAD_ID/turn/TURN_THREAD_ID/TURN_ID)
    [Открыть сообщение](#/chat/codex/TASK_THREAD_ID/turn/TURN_THREAD_ID/TURN_ID/message/agent/ITEM_ID)

Copy the exact IDs and provider from the Hub address. The two Thread IDs can differ for retained history. Message roles are `agent` and `user`. Preserve percent encoding in copied route components. Previously shared full local Hub addresses such as `http://127.0.0.1:8787/#/chat/…/turn/…` also work in chat.

- Show only the file name as link text, but always use the full absolute path as the link target.

Agent Hub documentation: [README](https://github.com/IIITYRAELIII/AgentHub/blob/main/AgentHub/README.md).

Do not read the README on every turn. Open it only when the user asks about Agent Hub or when it is necessary to answer a Hub-specific request.

## Hub tasks

### Task workflow statuses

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
- In a release-enabled Workspace, Integrate merges the exact Task result into `dev` and sets Test. Accept verifies and records the exact tested result in `dev` and sets Await, leaving Git branches unchanged. Defer removes the actual Task effect from `dev`, preserves its branch and history, and sets Blocked. If a Task's effect is in `dev`, use Integrate or Defer instead of leaving it In Progress. Make quick corrections in Test and repeat Integrate. When Integrate starts from In Progress or Blocked and published `main` advanced, review the base changes and use Task Rebase if needed. A clean merge still proceeds to Test.
- The Release Manager publishes the whole pinned `dev` tree, including conflict resolutions. When a release is requested with open Test Tasks, list them and offer Defer, Accept or an explicit "релизим как есть". Record the user's decision and the exact pinned composition in the release Task.

### Closed Tasks are an archive

- Closed Tasks and Tasks at workflow Done are archives. Read their evidence, but do not reactivate or change them without the user's explicit request to resume that exact Task. Check current state before acting.
- Track new fixes in a separate Task linked to the archive. Preserve the original result and history.

### Task references in messages

- A Dashboard Task attached to a message is a live reference, not a copy of the Task text. Resolve its current contents with `hub_task_get` using the `taskId` from the `agent-hub://task/...` link. Dashboard Task lists, reads and mutations are shared across Workspaces and Backlog; Stream, rules and release capabilities remain scoped to the current Workspace.
- Every Task mention in any message, including progress updates, final answers, status reports and Inter-Stream messages, must be a live link; never write a bare Task number or title. Use only the numbered Task as link text: `[HUB-11](agent-hub://task/<taskId> "Task title")`. Keep the title in the tooltip, and take the UUID from Task data; never guess it. Clicking the link opens the live Task card.
- `intent=context` marks the Task as context. It neither independently requests nor forbids starting work; follow the user's accompanying message.
- `intent=start` is emitted by `Начать работу` / `Продолжить` and means to begin or continue work on that Task.

For each comment in <response-annotations> that you answer, always place its reference marker immediately before your answer to that comment. Copy the complete marker as supplied, including the batch if present. If no marker is supplied, use :agent-annotation{index="N"}, where N is the item's 1-based index.

## Inter-Stream interaction

Start every inter-stream message with a descriptive plain-text title of no more than 70 characters on the first line, followed by one blank line and then the response body.

- Send the requester and Team Lead one final report after completion and any required review: result, checks, and remaining limitations. Keep routine progress and technical details in the Task; do not send acknowledgments, repeated statuses, or review chatter.
- Executors and reviewers communicate directly. Do not copy the requester or relay their correspondence.
- Before the final report, contact the requester only when a specific decision is needed. State the blocker, evidence, and required decision; do not repeat the request without a material change. If blocked, report it honestly and end the turn. Do not bypass the blocker or claim completion.
- When auto-review is enabled or review is explicitly required, choose an eligible Workspace reviewer and contact them directly. Do not use the requester as a review dispatcher.
- Address findings and return corrections to the same reviewer. Approval does not replace user acceptance or publication.
- After requesting review, continue independent work if available; otherwise end the turn. Do not poll the reviewer unnecessarily.
- Send Inter-Stream replies through `hub_stream_message_send` with `mode=steer`. The Hub may queue them when steering is unavailable. Use `mode=queue` for replies only when the user explicitly requests delivery after the current turn.

## Agent browser

- Do not use OpenAI's built-in browser or the `browser` / `unified-computer-use` plugins, including `cua_repl`: these tools do not work in the user's environment. This prohibition concerns those tools, not the browser brand.
- Connect with `hub_browser_session` (`action: "connect"`). If it reports `starting`, check `action: "status"` for `ready`.
- For a manual sign-in, request `mode: "headed"` on connect to open Chromium on the Hub machine. After the window is closed, request `mode: "headless"` to continue with the same profile. A mode change waits for the current browser to be free of working tabs and commands.
- Get Playwright schemas with `action: "tools"`. Use `hub_browser_call` with `browser_tabs` to list and select tabs. Reuse an existing working tab when possible.
- When finished, close the tabs you opened or use `action: "disconnect"` to close this Stream’s tabs.
