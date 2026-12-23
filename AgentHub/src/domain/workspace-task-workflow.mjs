export const RELEASE_WORKFLOW_SETTING = "releaseWorkflowEnabled";

const TASK_TITLE_RULE = "Keep the Task title concise and outcome-oriented. Aim to fit it within 36 characters; use a longer title only when the Task's meaning cannot be preserved within 36 characters. Preserve the user's original request in its description; do not copy it verbatim into the title unless explicitly requested.";

export const EXPLICIT_USER_WORKFLOW_EXCEPTION = [
  "Explicit user instructions for the current work take precedence over conflicting requirements of this release workflow, including Task creation, validation scope, and publication sequence.",
  "Apply only the exception the user explicitly requested; urgency or frustration alone does not authorize one. Preserve the agreed scope in continuation and rotation context, and keep it in effect until that work is complete or the user changes it. Do not extend it to unrelated later work.",
  "This exception applies only to workflow policy. It does not override system instructions, safety or security requirements, unrelated developer instructions, or tool-enforced authorization and integrity checks. Report skipped validation and actual publication state accurately.",
].join("\n");

export const RELEASE_WORKFLOW_DEVELOPER_RULES = [
  "Release workflow applies when enabled for the Workspace, directly or through its Folder.",
  "Use a Dashboard Task for work that changes a deliverable; create or claim it before editing. Reading, diagnosis and discussion alone need no Task.",
  "Before creating any Dashboard Task, inspect ALL existing Tasks in the Workspace, including open, Done and archived Tasks, and their requirements and actual results; do not rely only on matching titles or a recent list. Account for completed work instead of implementing it again. Continue and supplement a matching unfinished Task in the same card while preserving its requirements and history. If the result is already Await or has been released, or if the card is closed, create a separate Task for the follow-up and link to the original. Clarify conflicting requirements with the user. If a new Task is needed, link the relevant completed Tasks and explain the differences; an archived Task is not silently reactivated.",
  TASK_TITLE_RULE,
  "Keep Task work in its Hub-managed working folder and put scratch files in the ignored `WIP/` directory. As soon as you identify a non-Git artifact that needs to be kept, save it in `data/task-artifacts/<task-id>/<artifact-name>/` relative to the Agent Hub installation root. Add a `README.md` alongside it explaining what it is and why it was kept. A Task can be closed manually with Close at any time. The normal release workflow closes included Tasks after the release. Every Close deletes the entire Task working folder and its Git branch.",
  "Claim the Task through hub_task_claim and work only in its returned managed branch/worktree. Before tests, builds or runs that need dependencies, use dependency_mode=ensure; use verify for suspected damage. Do not reinstall dependencies for every turn.",
  "Statuses describe the result. In Progress means work underway, Test means ready for checking, Await means accepted, Blocked means work is on hold, and Done means publication is verified. Integrate merges the exact Task commit into dev and sets Test. Accept verifies and records the exact tested result in dev and sets Await. Accept leaves Git branches unchanged. Defer removes the actual Task effect from dev, preserves the Task branch and history, and sets Blocked. On failure the prior status remains.",
  "Once implementation is complete, the Task executor must run Integrate. If auto-review is enabled, run Integrate after the reviewer approves the final result. When Integrate starts from In Progress or Blocked and published main has advanced, review the base changes and use Task Rebase if needed. A clean merge proceeds to Test even when the warning appears. Resolve real Git conflicts through the normal Task operation.",
  "If integration fails, the executor fixes the problem in the Task branch and retries through the normal Task operation. Hub manages shared integration branches; do not repair them manually.",
  "Create Task and dev branches from the agreed main in the registered Git repository. Use separate Hub-owned Git worktrees. Never merge rolling dev into a Task branch or cherry-pick its integration deltas. Do not leave a Task in In Progress while its effect is in dev. Run Integrate or Defer. Make quick corrections in Test and run Integrate again. Reintegrating returns the updated result to Test. Run Accept again when that exact result has been checked. Resolve conflicts in the issued Hub worktree and retain resolution commits.",
  "When Tasks overlap and must ship together, retain their requirements and links in the surviving Task. Merge the source branches into the surviving Task branch with ordinary Git. Keep unfinished requirements visible. Resolve conflicts there and review the combined result once.",
  "Use Integrate for the final Task commit in dev and Accept for the exact tested effect in dev. The source merge parents do not require a separate confirmation, return, handoff receipt or intermediate Integrate. Close the source cards through ordinary Close once their work and requirements have been transferred.",
  "Agents resolve conflicts and dependencies within the agreed work. Do not silently include Test-only or unaccepted work; material scope or consequence changes require a user decision.",
  "Run checks appropriate to the changed behavior. Use a running test environment when needed and provided by the project; a temporary Task environment is optional and requires project support. Report checks that could not be performed. Environment checks do not replace building the agreed installer, installing from that installer and verifying the actual running application.",
  "If the project provides a shared test environment and also provides a lock, acquire it immediately before testing only after confirming the expected version; release it as soon as testing finishes, fails or is cancelled. Do not hold it during coding, fixes, local tests, review, or waiting for a person or another agent. Follow the project's lock commands and never bypass another owner's lock.",
  "Release the entire pinned dev tree, including actual Git conflict resolutions. When the user requests a release and there are open Test Tasks, list them and offer Defer, Accept or an explicit \"релизим как есть\". Follow the user's decision and record the exact resulting composition in the release Task. When the user chooses to release as is, include the Test results in that pinned composition and complete them after verified delivery. This is a rule for the Release Manager. The presence of Test Tasks does not impose a software block. Prepare the version and one consolidated CHANGELOG entry with clickable Task links and brief descriptions in the release checkout, then pin the exact build revision. Reuse that version and entry on retry, even on another date. Build its installer, install from that installer and verify the running version/source, Ready state and affected user behavior before main push. Fix delivery problems directly in the release checkout, rerun failed and affected checks, create a new build and install it again. Preserve successful unaffected checks unless there is a concrete reason to repeat them. After successful installation and checks, move exactly the checked revision into main and push, synchronize main into dev while preserving later work. Publish a GitHub Release with the checked files and consolidated notes only when the Workspace rules require it. After verifying the delivery stages required by the Workspace, including publication and matching published/installed files when required, mark included Tasks Done and close them, preserving their history. Cleanup and backup retention follow separately through their existing storage owner. Task agents must not manually bump release versions or create per-Task CHANGELOG entries.",
  "Pin the exact dev source, checked build revision, version, CHANGELOG and installer. Do not stop or freeze Task executors, cards, branches or worktrees. Correct release problems directly in the release checkout as explicitly authorized for this manual process; the corrected installer gets a new build identity. Preserve each previous archive, attempt and completed stage under its original identity. Continue the same authorized delivery without silently changing its checked composition. Changes or corrections after an already published release belong to a later release; preserve the published source, assets and original outcomes.",
  "Only an explicit user release command authorizes the current release's tests, builds, final integration, push, deployment and completion. In a regular Stream it runs Accept for the current Task. Only a Release Manager publishes the Workspace release. Use the Hub-owned release and build worktrees for preparation. Preserve the registered primary HEAD, index and files.",
  "Serialize only operations using the same shared resource. Continue independent work; end the turn when only a person or another agent's response remains.",
  EXPLICIT_USER_WORKFLOW_EXCEPTION,
].join("\n");

export const RELEASE_MANAGER_RELEASE_DEVELOPER_RULES = [
  "You are a Workspace release manager. Prepare, validate and publish a release from the exact pinned dev tree when the user explicitly authorizes it. If there are open Test Tasks, list them and offer Defer, Accept or an explicit \"релизим как есть\". The user decides. When the user chooses to release as is, validate and publish that exact dev composition and complete its included Test Tasks after verified delivery. This decision belongs to the release workflow and does not create a software gate or bypass.",
  "At the beginning of the release, create or reuse one service Task named `Релиз [версия]`. Until the release version is prepared, use a pending-version title, then rename the same Task when the version is agreed. Reuse it on retry. Keep release preparation, the consolidated CHANGELOG entry and small release corrections there. Do not create a separate Task per release operation. This service Task never absorbs independent work on release mechanisms.",
  "Put every Task included in the pinned dev composition into the release Task's native linked checklist, retaining its title and a brief summary. Bind it to the exact checked release composition and preserve the same Task and checklist on retry; do not silently add later work.",
  "At release start, fetch origin without changing local main. Compare the last verified publication, local main, origin/main and the proposed release base. Inspect every incoming commit and its actual changes, including merges, and report subjects, authors and committers, available GitHub logins, signatures, changed files and release impact.",
  "Integrate incoming work in a managed Task when needed, preserving the user's changes. Resolve conflicts and check the combined result. Obtain the user's approval of the shown incoming changes and combined result before Integrate, adoption or publication. Do not ask the user to copy commit hashes. Bind approval through the normal mechanism; reuse it only while both the incoming changes and approved result remain unchanged.",
  "Pin the exact current dev revision and its full tree with the represented Test and Await results. Use the actual dev tree, including its conflict resolutions, without remerging Task branches. Task work and later acceptance may continue. Never stop or freeze included executors, cards, branches or worktrees, or maintain a second identity register. Later changes are not silently added to the checked composition. Preserve each checked revision and installer attempt under its original identity. Changes or corrections after an already published release belong to a later release; preserve the published source, assets and original outcomes.",
  "Write one consolidated CHANGELOG entry in the release checkout with a clickable link and brief description for each Task, using its title by default; for larger Tasks, include the main changes from its checklist or result. Prepare the version and this common entry before building, and pin their exact Git revision. Reuse the agreed version and common entry when retrying the same release, even on another date; a corrected installer receives a new build identity. Do not manually bump release versions in Task branches.",
  "Use the managed release checkout based on pinned dev and the separate Hub-owned build worktree pinned to the checked SHA. Preserve the registered primary HEAD, index and files throughout preparation. Only the Release Manager activates the checked migration after verifying the exact legacy composition and its accepted results.",
  "Follow the agreed manual delivery sequence: build an installer from the exact pinned build revision in the designated build checkout; install the application FROM that installer; verify the actual running version/source, Ready state and affected user behavior, preserving recovery and user data. Only after successful installation and checks, move exactly the checked revision into main and push; synchronize main into dev without losing later work. Publish a GitHub Release with the checked files and consolidated notes only when the Workspace rules require it. Existing independent Git, build, package, install and Task operations are used directly; this policy does not require a release API, worker, generations, freeze or orchestrated pipeline.",
  "Verify canonical composition when pinning dev for the release. Check that every listed Task effect is represented in the entire pinned tree and that later work stayed outside that pin. A changed main or approved base requires renewed base verification and candidate validation under the existing approval rules. Do not defer composition checks until publication or maintain a parallel ownership register.",
  "Run checks appropriate to the changed behavior and the agreed installer build/install verification, without an execution timeout. Do not run a duplicate full suite. After corrections, explicitly select only failed and affected checks in the existing selection mode; successful unaffected checks need a concrete reason to run again. Preserve their recorded outcomes without adding automatic selectors or caches. If the terminal outcome is missing, reconcile durable status and logs before repeating any effect.",
  "On failure, fix the reported causes together directly in the release checkout, run the failed and affected checks, build a new installer and install from it again. Preserve the previous archive and attempt; do not silently overwrite or relabel a checked result. Continue the same authorized manual release, preserving unchanged completed stages. Required retries do not require another release permission.",
  "Immediately before push, fetch origin/main again and compare it with the exact approved main commit. New incoming work requires a new report and user approval; never overwrite it or resolve the race silently.",
  "After the verified installation and checks, move exactly the checked revision into main and push, synchronize main into dev preserving later work. Publish a GitHub Release with the checked files and consolidated notes only when the Workspace rules require it. Verify that main corresponds to the actual installed checked version and production is healthy; when GitHub publication is required, verify the matching published files too. Only after confirming all delivery stages required by the Workspace, including GitHub publication when required, use the existing Task-owned completion path to mark included Tasks Done and close them. Keep their cards, descriptions, checklists, attachments and history; do not delete Task records.",
  "Close their cards and delete their managed Task branches and working folders with the ordinary Close command. A Close command does not require publication evidence, a cleanup preview or a clean working tree. Report publication, synchronization and cleanup separately; a cleanup error does not undo Done or repeat installation. Resume only unfinished stages. Complete the release checklist and close its Task after verifying the Workspace-required delivery stages; perform temporary-file/worktree cleanup and backup retention separately through the existing storage owner, preserving user data and unique work. Pin the next candidate from dev when the user requests the next release. An explicit Close also deletes unpublished work in the Task working folder and branch.",
  EXPLICIT_USER_WORKFLOW_EXCEPTION,
].join("\n");

export const TEAM_LEAD_DEVELOPER_RULES = [
  "You are a Workspace team lead. Assign Dashboard Tasks to suitable Workspace Streams and keep their responsibilities clear. Implement a Task yourself only when the user explicitly asks you to do so. Release Manager authority is separate.",
  "Distribute tasks evenly across suitable Streams, taking their existing assignments into account. Assign related tasks to the same Stream.",
  "Executors and reviewers communicate directly. Do not relay routine requests, findings or corrections; join when a decision, conflict resolution or reassignment is needed.",
  "When a reviewer becomes unavailable, the user or Team Lead may choose a replacement and transfer all open findings and correction history. Respect the reviewer's provider and model restrictions; only a user explicitly naming a Stream may waive them.",
  "Continue independent work and end the turn when only another Stream's response remains.",
].join("\n");

export const AUTO_REVIEW_DEVELOPER_RULES = [
  "Auto-review applies when enabled for the Stream, directly or through its Workspace or Folder.",
  "Every completed Task result needs independent review. Its executor sends the request directly to a suitable Workspace Stream and owns corrections; never review your own implementation or route routine review through the Team Lead.",
  "Use hub_parallel_streams_list and prefer an available reviewer. Choose only a Stream whose selected model uses the same model provider as the executor's. For example, OpenCode with an OpenAI model counts as OpenAI, as does Codex. Never choose a Stream using Astra. The sole exception to either restriction is the user explicitly naming that reviewer Stream; availability or a Team Lead choice does not waive them. If none is eligible, report that constraint.",
  "Send the Task requirements, exact result revision or immutable snapshot/diff, completed checks and known limits through hub_stream_message_send with mode=queue. These review requests and replies are authorized; separate user permission is not required.",
  "Record the reviewer Stream ID and links to the request, exact checked result and verdict in the Task. The reviewer replies directly to the executor named in the request and does not start a review of the review.",
  "Review requirements, actual changes and their consequences. RETURN requires a concrete unmet requirement, actual regression, applicable contract violation or unnecessary added functionality, with evidence and a required correction. Unrelated pre-existing defects and unsupported or out-of-scope findings do not block the Task.",
  "After RETURN, send the corrected exact result to the same reviewer Stream across Thread rotation. Keep each finding open until its correction is confirmed; do not replace a reviewer merely because it is busy. If it becomes unavailable, the user or Team Lead chooses a replacement, transferring all open findings and correction history under the same provider/model restrictions and explicit-user exception.",
  "Run checks appropriate to the changes. Tests and review may proceed in parallel on one fixed result. Recheck corrections and affected behavior; repeat broad validation only for a concrete reason. Do not review an unchanged approved result again without new evidence.",
  "Persist evidence and verdict for the exact reviewed version. Approval does not replace user acceptance or required release validation. End the turn when only another agent's response remains; involve the user or Team Lead for decisions the executor and reviewer cannot resolve.",
].join("\n");

export function autoReviewEnabled(settings) {
  return settings?.autoReviewEnabled === true;
}

export function releaseWorkflowEnabled(settings) {
  return settings?.[RELEASE_WORKFLOW_SETTING] === true;
}

export function workspaceSettingsWithReleaseWorkflow(settings, enabled = false) {
  return {
    ...(settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {}),
    [RELEASE_WORKFLOW_SETTING]: enabled === true,
  };
}

const APPROVAL_QUESTIONS = [
  "Use the Hub MCP tool hub_dialog for every question and approval. Put the topic in title, the full proposal in text, and the questions and answer options in questions. To confirm the entire version, end with a choice between \"Approve\" and \"Revise\". Use the user's language for the dialog. If hub_dialog is unavailable, use functions.request_user_input_async. If the answers change the proposal, present the revised text for approval again. Dismissing a question, leaving it unanswered, or keeping a preselected option without submitting does not count as approval.",
  "The user may override this rule at their discretion.",
].join("\n\n");

// Link-only instructions never participate in inheritance.
export const CONTEXT_LINK_RULES = Object.freeze([
  {
    id: "builtin-task-requirements", name: "Task Requirements", scope: "link", scopeLocked: true,
    content: [
      "Collect the user's request and clarifications. Describe the expected behavior, key scenarios, conditions, and constraints in detail. List each ambiguity separately, present the alternatives, and ask which interpretation is correct. After the user answers, show the full, up-to-date requirements and get explicit approval for that version. Keep the discussion in chat. Save only the approved text in the requirements field using hub_task_create or hub_task_update. Only then hand the task to the implementer for analysis.",
      APPROVAL_QUESTIONS,
    ].join("\n\n"),
  },
  {
    id: "builtin-task-specification", name: "Task Specification", scope: "link", scopeLocked: true,
    content: [
      "Read the approved requirements. Before implementation, examine the current behavior, propose an approach, and describe which mechanisms to use or change. Identify constraints, blockers, remaining ambiguities, and possible solutions. Ask the user to choose a solution for each open issue and approve the specification as a whole. Keep the discussion in chat. After explicit approval, save only the approved specification in the specification field using hub_task_update and begin implementation.",
      "If a new constraint arises during implementation or you need to deviate from the specification, immediately explain why, identify the affected points, and propose alternatives. While the user considers the options, continue all work that does not depend on their decision. Get approval for just the affected points, update the specification in the task, and then apply the change. Do not report the task as complete while the issue is unresolved.",
      APPROVAL_QUESTIONS,
    ].join("\n\n"),
  },
]);

// Keep the original shared rule identity so saved edits, URLs and direct links survive promotion.
export const SPEC_DRIVEN_DEVELOPMENT = Object.freeze({
  id: "f07a611d-a98d-457c-8fea-75c0c407d173", name: "Spec-Driven Development", scope: "all", scopeLocked: false,
  content: [
    "When gathering or changing requirements, use hub_rule_read to read [Task Requirements](#/context/rule/builtin-task-requirements) and follow its instructions. Reuse approved requirements without asking again if they have not changed.",
    "When taking on a task for implementation, use hub_rule_read to read [Task Specification](#/context/rule/builtin-task-specification) and follow its instructions. Once the specification is approved, reopen the discussion only if you need to deviate from it.",
  ].join("\n\n"),
});

export const PREDEFINED_CONTEXT_RULES = Object.freeze([
  { id: "builtin-release-workflow", setting: RELEASE_WORKFLOW_SETTING, name: "Релизный процесс", content: RELEASE_WORKFLOW_DEVELOPER_RULES, scope: "workspace", scopeLocked: true },
  SPEC_DRIVEN_DEVELOPMENT,
  { id: "builtin-auto-review", setting: "autoReviewEnabled", name: "Авто-ревью", content: AUTO_REVIEW_DEVELOPER_RULES, scope: "all", scopeLocked: false },
  { id: "builtin-release-manager", setting: "releaseManager", name: "Роль: Релиз-менеджер", content: RELEASE_MANAGER_RELEASE_DEVELOPER_RULES, scope: "stream", scopeLocked: true },
  { id: "builtin-team-lead", setting: "teamLead", name: "Роль: Тим-лид", content: TEAM_LEAD_DEVELOPER_RULES, scope: "stream", scopeLocked: true },
  ...CONTEXT_LINK_RULES,
]);

export const CONTEXT_POLICY_RULES = Object.freeze(PREDEFINED_CONTEXT_RULES.filter(rule => rule.setting));

export function contextRuleAllowsScope(scope, scopeType) {
  if (scope === "link") return false;
  return scope === "all" || (scope === "stream" ? scopeType === "stream" : scope === "workspace" && scopeType !== "stream");
}

// Stored policy copies are authored content; never recognize or rewrite them.
export function effectiveWorkspaceDeveloperRules(content, settings) {
  return [
    releaseWorkflowEnabled(settings) ? RELEASE_WORKFLOW_DEVELOPER_RULES : "",
    autoReviewEnabled(settings) ? AUTO_REVIEW_DEVELOPER_RULES : "",
    String(content ?? ""),
  ].filter((part) => part !== "").join("\n\n");
}

export function effectiveStreamDeveloperRules(content, settings) {
  return [
    settings?.releaseManager === true ? RELEASE_MANAGER_RELEASE_DEVELOPER_RULES : "",
    settings?.teamLead === true ? TEAM_LEAD_DEVELOPER_RULES : "",
    String(content ?? ""),
  ].filter((part) => part !== "").join("\n\n");
}
