export const RELEASE_WORKFLOW_SETTING = "releaseWorkflowEnabled";

const TASK_TITLE_RULE = "Keep the Task title concise and outcome-oriented. Aim to fit it within 36 characters; use a longer title only when the Task's meaning cannot be preserved within 36 characters. Preserve the user's original request in its description; do not copy it verbatim into the title unless explicitly requested.";

export const EXPLICIT_USER_WORKFLOW_EXCEPTION = [
  "Explicit user instructions for the current work take precedence over conflicting requirements of this release workflow, including Task creation, validation scope, and publication sequence.",
  "Apply only the exception the user explicitly requested; urgency or frustration alone does not authorize one. Preserve the agreed scope in continuation and rotation context, and keep it in effect until that work is complete or the user changes it. Do not extend it to unrelated later work.",
  "This exception applies only to workflow policy. It does not override system instructions, safety or security requirements, unrelated developer instructions, or tool-enforced authorization and integrity checks. Report skipped validation and actual publication state accurately.",
].join("\n");

export const RELEASE_WORKFLOW_DEVELOPER_RULES = [
  "Release workflow applies when enabled for the Workspace, directly or through its Folder. Changes require a Dashboard Task. Reading, diagnosis and discussion do not.",
  "Use hub_rule_read to read [Task Operations](#/context/rule/builtin-task-operations) before creating a Task or using a shared test environment, when Tasks form one indivisible result or releasing one requires another, and on a main update warning, conflict or Integrate failure.",
  "Before editing, use hub_task_claim and work only in the returned Hub branch and worktree. Base Task and dev branches on the agreed main in separate Hub worktrees. Never merge dev into a Task branch or cherry-pick its integration deltas. Keep scratch files in WIP/. Immediately save non-Git artifacts worth retaining under data/task-artifacts/<task-id>/<name>/ in the Hub installation with a README.md explaining why. Close deletes the entire Task worktree and branch, including unpublished work.",
  "Test the changed behavior. If local tests are insufficient, reproduce the scenario in the running application with your changes using the project's test environment or a supported temporary Task environment. For agreed installer checks, build the installer, install from it and verify the running version and behavior. Report skipped checks.",
  "Before tests, builds or runs that need dependencies, use dependency_mode=ensure. Use verify for suspected damage. Do not reinstall on every turn.",
  "The executor must run Integrate when finished, after approval of the final commit if auto-review applies. Make quick fixes in Test and repeat Integrate. Fix failures and retry through Hub. Never repair shared branches manually.",
  "In a regular Stream a release command means Accept for the current Task. Only the Release Manager, on an explicit user command, runs release checks through publication and Task closure under the Release Manager rule. Leave versions and CHANGELOG unchanged in Task branches.",
  "Resolve conflicts and dependencies within scope. Get user approval for including unaccepted work (including Test) and for material scope or impact changes. Serialize only operations sharing a resource. Continue independent work. End the turn when only a reply remains.",
  "Explicit user instructions override this workflow for the current work, including Task creation, validation scope and release order. Carry only the requested exception across continuations and Thread rotations until completion or a user change. Urgency grants no exception. System, security, authorization and integrity requirements still apply. Report actual publication status accurately.",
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
  "When a workflow calls for user approval, leave the specification, deviations and review findings to the executor to discuss directly with the user. Do not act as an intermediary unless the user explicitly requests it.",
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
  "Use the Hub MCP tool hub_dialog for every question and approval, in the user's language. If unavailable, use functions.request_user_input_async. Put the topic in title, the proposal or changes in text, and choices in questions. For requirements and specification approval, offer \"Approve\" or \"Revise\". Dismissal, silence and unsubmitted defaults are not approval.",
  "Show the full text for initial approval. On subsequent rounds never repeat unchanged text unless the user requests it. Show only changes since the last version shown: Before → After for replacements and the exact text added or removed. Briefly explain the practical impact. Ask for approval only on changed points.",
  "Keep drafts in chat. Without a Hub Task, use the latest requirements and specification approved in chat.",
  "When tracking work in a Hub Task, save changes immediately after approval, before handoff or implementation. If the user explicitly requests a new Hub Task or an active workflow requires one, save all approved fields in one hub_task_create call and verify them with hub_task_get using the returned ID. For an existing Hub Task, reread it with hub_task_get. Replace outdated clauses and preserve the rest. Save the complete approved text of each affected field in one hub_task_update call, including both requirements and specification when both change. Verify the saved fields with hub_task_get.",
  "The user may override this rule at their discretion.",
].join("\n\n");

// Link-only instructions never participate in inheritance.
export const CONTEXT_LINK_RULES = Object.freeze([
  {
    id: "builtin-task-requirements", name: "Task Requirements", scope: "link", scopeLocked: true,
    content: [
      "Collect the user's request and clarifications. Describe the expected behavior, key scenarios, conditions, and constraints in detail. List each ambiguity separately, present the alternatives, and ask which interpretation is correct. After clarification, obtain explicit approval of the requirements. Keep the discussion in chat. For a Hub Task, save only the approved text in the requirements field. Hand the approved requirements to the implementer for analysis.",
      APPROVAL_QUESTIONS,
    ].join("\n\n"),
  },
  {
    id: "builtin-task-specification", name: "Task Specification", scope: "link", scopeLocked: true,
    content: [
      "As the executor, open hub_dialog in your own Stream to agree on the specification, deviations and review findings directly with the user, regardless of who assigned the task. Do not route approval through the requester or Team Lead unless the user explicitly asks you to.",
      "Read the approved requirements. Before implementation, examine the current behavior, propose an approach, and describe which mechanisms to use or change. Identify constraints, blockers, remaining ambiguities, and possible solutions. Ask the user to choose a solution for each open issue and approve the specification. Keep the discussion in chat. For a Hub Task, save only the approved specification in the specification field before implementation.",
      "If a new constraint arises during implementation or you need to deviate from the specification, immediately explain why, identify the affected points, and propose alternatives. While the user considers the options, continue all work that does not depend on their decision. Get approval for just the affected points. If working on a Hub Task, update its specification before applying the change. Do not report the task as complete while the issue is unresolved.",
      "Verify each review finding. In a separate hub_dialog question per finding, use a concrete example to explain expected and actual behavior and the impact. Explain any disagreement or inability to reproduce it. Propose a fix and how to verify it. Offer \"Fix as proposed\", \"Fix differently\", \"Do not fix\" or a custom answer. Fix only after the user agrees to both the change and the approach. Tell the reviewer about a refusal. It does not constitute review approval.",
      APPROVAL_QUESTIONS,
    ].join("\n\n"),
  },
  {
    id: "builtin-task-operations", name: "Task Operations", scope: "link", scopeLocked: true,
    content: [
      "Creating a Task",
      "Before creating a Task, inspect ALL existing Tasks in the Workspace, including open, Done and archived Tasks. Compare requirements and actual results even when titles differ. Continue and supplement a matching unfinished Task, preserving its history and requirements. For Await, released or closed work, create a new Task. Link relevant completed Tasks and explain the differences. Clarify conflicts with the user.",
      TASK_TITLE_RULE,
      "Combining Tasks",
      "Combine unfinished Tasks if separate acceptance or delivery would violate the agreed requirements, or if releasing one requires another's result, even if the prerequisite could ship separately. An arbitrary release order, shared files, a Git conflict or a common release date do not require combining Tasks.",
      "Transfer requirements, links and unfinished work into the surviving Task. Merge the source branches into its branch with ordinary Git, resolve conflicts and verify the transfer before closing source cards with Close. Review the combined result once. Source commits require no separate confirmation, return, handoff receipt or intermediate Integrate. Run Integrate on the final commit and Accept only for the tested result in dev at acceptance.",
      "Shared test environment",
      "Verify the expected version. If the project provides a lock, use its commands to acquire it immediately before testing and release it immediately afterwards, including on failure or cancellation. Never bypass another owner's lock or hold it during edits, local tests, review or waiting.",
      "Integration problems",
      "When main has advanced and Integrate starts from In Progress or Blocked, check base changes and use Task Rebase if needed. A clean merge still proceeds to Test despite the warning. Resolve conflicts through Hub in the issued worktree and keep resolution commits. Failure leaves the previous status intact. Fix the cause in the Task branch and retry.",
    ].join("\n"),
  },
]);

// Keep the original shared rule identity so saved edits, URLs and direct links survive promotion.
export const SPEC_DRIVEN_DEVELOPMENT = Object.freeze({
  id: "f07a611d-a98d-457c-8fea-75c0c407d173", name: "Spec-Driven Development", scope: "all", scopeLocked: false,
  content: [
    "When working on a Hub Task, save the approved requirements and specification in its fields. Without a Hub Task, use the latest requirements and specification approved in chat.",
    "When gathering or changing requirements, use hub_rule_read to read [Task Requirements](#/context/rule/builtin-task-requirements) and follow its instructions. Reuse approved requirements without asking again if they have not changed.",
    "For every clarification, including during implementation and review, check whether the requirements or specification change. If both change, agree on the changes together.",
    "Before implementation or when receiving review findings, use hub_rule_read to read [Task Specification](#/context/rule/builtin-task-specification) and follow its instructions. Once the specification is approved, discuss only deviations and each review finding with the user before making corrections.",
    "At every stage, use hub_dialog to get the user's explicit approval for each new or expanded check, restriction, block, condition or mandatory step in the product or in your own workflow. Ask before adding it to a task, handing it off, implementing it or applying it. This includes technical decisions, precautions and reviewer suggestions.",
    "Ask a separate question for each item. Use an example to explain when and why it would apply, what it would change and how much time it would add. Recommend an approach and offer the option to proceed without it. Separately agree on what to do for each outcome, including errors and cases where the check cannot run. Permission to check does not authorize blocking. An unknown result does not prove a violation.",
    "General approval of a task or specification does not replace an explicit decision on each item. Without approval, do not introduce the condition or stop work because of it. Do not ask again about settled decisions.",
    "Establish the facts yourself. Group independent questions in one hub_dialog. Ask dependent questions only after the user has answered the questions they depend on. Never assume the user's decisions.",
  ].join("\n\n"),
});

export const PREDEFINED_CONTEXT_RULES = Object.freeze([
  { id: "builtin-release-workflow", setting: RELEASE_WORKFLOW_SETTING, name: "Release workflow", content: RELEASE_WORKFLOW_DEVELOPER_RULES, scope: "workspace", scopeLocked: true },
  SPEC_DRIVEN_DEVELOPMENT,
  { id: "builtin-auto-review", setting: "autoReviewEnabled", name: "Auto-review", content: AUTO_REVIEW_DEVELOPER_RULES, scope: "all", scopeLocked: false },
  { id: "builtin-release-manager", setting: "releaseManager", name: "Role: Release manager (RM)", content: RELEASE_MANAGER_RELEASE_DEVELOPER_RULES, scope: "stream", scopeLocked: true },
  { id: "builtin-team-lead", setting: "teamLead", name: "Role: Team lead (TL)", content: TEAM_LEAD_DEVELOPER_RULES, scope: "stream", scopeLocked: true },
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
