import { createHash } from "node:crypto";
import { normalizedResponseAnnotationItemId } from "./response-annotation-source.mjs";
import { boundedTraceId } from "./codex-trace-budget.mjs";
import { assistantTraceAnnotationPresentation, normalizedResponseAnnotationTarget, preferredResponseAnnotationTarget, responseAnnotationTargetForMessages } from "./codex-response-annotation.mjs";

const MAX_RUN_ACTIVITY_BYTES = 2_500_000;
// This module replaces its normalized entries and owns mutations to its
// groups. Legacy and provider-supplied records are measured as they arrive.
const runActivityEntrySizes = new WeakMap();

export function normalizedNativeTraceOrder(value) {
  const { sequence, index } = value ?? {};
  return typeof sequence === "string" && /^[\da-f-]{36}$/u.test(sequence)
    && Number.isSafeInteger(index) && index >= 0 ? { sequence, index } : undefined;
}

function normalizedRunActivity(activity, fallbackId) {
  const id = String(activity.id ?? "").trim()
    || fallbackId;
  const exchangeAfterUser = normalizedResponseAnnotationTarget(activity.exchangeAfterUser);
  const nativeOrder = normalizedNativeTraceOrder(activity.nativeOrder);
  const sourceItemId = normalizedResponseAnnotationItemId(activity.sourceItemId);
  return {
    id,
    ...(sourceItemId ? { sourceItemId } : {}),
    ...(activity.toolName ? { toolName: String(activity.toolName).slice(0, 200) } : {}),
    ...(exchangeAfterUser ? { exchangeAfterUser } : {}),
    ...(nativeOrder ? { nativeOrder } : {}),
    type: String(activity.type ?? "stage"),
    label: String(activity.label ?? "Действие"),
    detail: String(activity.detail ?? ""),
    status: String(activity.status ?? "running"),
    time: activity.time ?? new Date().toISOString(),
  };
}

function trackRunActivityEntry(entry) {
  runActivityEntrySizes.set(entry, null);
  return entry;
}

function activityEntryBytes(entry) {
  const cached = runActivityEntrySizes.get(entry);
  if (typeof cached === "number") return cached;
  const bytes = Buffer.byteLength(JSON.stringify([entry])) - 2;
  if (cached === null) runActivityEntrySizes.set(entry, bytes);
  return bytes;
}

function activityGroupBytes(group) {
  const cached = runActivityEntrySizes.get(group);
  if (cached === undefined) return activityEntryBytes(group);
  if (cached !== null) return cached;
  const { activities } = group;
  let bytes = Buffer.byteLength(JSON.stringify({ ...group, activities: [] }));
  bytes += Math.max(0, activities.length - 1);
  for (const activity of activities) bytes += activityEntryBytes(activity);
  runActivityEntrySizes.set(group, bytes);
  return bytes;
}

function trimRunActivityCollection(entries, entryBytes) {
  let kept = entries.length;
  let bytes = 2;
  while (kept > 0) {
    const nextBytes = bytes + entryBytes(entries[kept - 1]) + (kept < entries.length ? 1 : 0);
    if (nextBytes > MAX_RUN_ACTIVITY_BYTES && kept < entries.length) break;
    bytes = nextBytes;
    kept -= 1;
  }
  if (kept > 0) entries.splice(0, kept);
}

function trimUpdatedRunActivityGroups(groups, group) {
  if (runActivityEntrySizes.has(group)) runActivityEntrySizes.set(group, null);
  trimRunActivityCollection(groups, activityGroupBytes);
}

function runActivityGroups(run) {
  if (!Array.isArray(run.activityGroups)) run.activityGroups = [];
  return run.activityGroups;
}

function currentRunActivityGroup(run) {
  const groups = runActivityGroups(run);
  const currentId = String(run.currentActivityGroupId ?? "").trim();
  let group = currentId ? groups.find((entry) => entry.id === currentId) : null;
  if (!group) {
    group = trackRunActivityEntry({
      id: `activity:${String(run.turnId ?? run.id ?? "current")}`,
      reasoning: "",
      activities: [],
    });
    groups.push(group);
    run.currentActivityGroupId = group.id;
  }
  return group;
}

export function latestTurnExchangeUser(messages) {
  const user = (messages ?? []).findLast(message => message?.role === "user");
  return normalizedResponseAnnotationTarget(user);
}

export function upsertRunReasoningBlock(run, {
  id, sourceItemId = id, kind = "reasoning", phase, text = "", delta = "",
  responseAnnotationTarget, exchangeAfterUser, nativeOrder,
} = {}) {
  if (!run) return null;
  const groupKind = phase === "partial_answer" ? phase : kind === "commentary" ? "commentary" : "reasoning";
  const groupId = `${groupKind}:${boundedTraceId(String(id ?? "current").trim() || "current")}`;
  const groups = runActivityGroups(run);
  let group = groups.find((entry) => entry.id === groupId);
  if (!group) {
    group = trackRunActivityEntry({ id: groupId, reasoning: "", activities: [] });
    const target = normalizedResponseAnnotationTarget(responseAnnotationTarget)
      ?? responseAnnotationTargetForMessages(run.userMessages);
    if (target) group.responseAnnotationTarget = target;
    groups.push(group);
  }
  if (phase === "commentary" || phase === "partial_answer") group.phase = phase;
  const predecessor = normalizedResponseAnnotationTarget(exchangeAfterUser);
  if (predecessor && !Object.hasOwn(group, "exchangeAfterUser")) group.exchangeAfterUser = predecessor;
  const position = normalizedNativeTraceOrder(nativeOrder);
  if (position && !group.nativeOrder) group.nativeOrder = position;
  if (text) group.reasoning = String(text).trim();
  else if (delta) group.reasoning = `${group.reasoning}${String(delta)}`.slice(-40_000);
  const nativeItemId = normalizedResponseAnnotationItemId(sourceItemId);
  if (nativeItemId) group.sourceItemId = nativeItemId;
  if (phase !== "partial_answer" || groups.at(-1) === group) run.currentActivityGroupId = groupId;
  trimUpdatedRunActivityGroups(groups, group);
  return group;
}

function uniqueTraceSources(entries) {
  const sources = new Map();
  for (const entry of entries) {
    const sourceItemId = normalizedResponseAnnotationItemId(entry?.sourceItemId);
    if (sourceItemId) sources.set(sourceItemId, sources.has(sourceItemId) ? null : entry);
  }
  return sources;
}

export function preserveRunActivityNativeOrder(previous, groups) {
  const previousEntries = Array.isArray(previous) ? previous : [];
  if (!groups.length || !previousEntries.some(group => group.nativeOrder
    || group.activities?.some(activity => activity.nativeOrder))) return groups;
  const activities = entries => entries.flatMap(group => group.activities ?? []);
  const previousGroups = uniqueTraceSources(previousEntries);
  const previousActivities = uniqueTraceSources(activities(previousEntries));
  const currentGroups = uniqueTraceSources(groups);
  const currentActivities = uniqueTraceSources(activities(groups));
  function preserve(entry, prior, incoming) {
    const sourceItemId = normalizedResponseAnnotationItemId(entry.sourceItemId);
    if (incoming.get(sourceItemId) !== entry) return entry;
    const corresponding = prior.get(sourceItemId);
    const nativeOrder = normalizedNativeTraceOrder(corresponding?.nativeOrder);
    const exchangeAfterUser = normalizedResponseAnnotationTarget(corresponding?.exchangeAfterUser);
    // Wire start order can survive a snapshot written in completion order.
    return corresponding?.id === entry.id && nativeOrder && exchangeAfterUser
      ? { ...entry, nativeOrder, exchangeAfterUser } : entry;
  }
  return groups.map(group => ({
    ...preserve(group, previousGroups, currentGroups),
    activities: (group.activities ?? []).map(activity => preserve(activity, previousActivities, currentActivities)),
  }));
}

export function preserveRunActivityAnnotationTargets(run, groups, owner = null) {
  const values = Array.isArray(groups) ? groups : [];
  if (!run?.provider || !run.threadId || !run.turnId
    || owner?.provider && owner.provider !== run.provider
    || owner?.threadId && owner.threadId !== run.threadId
    || owner?.turnId && owner.turnId !== run.turnId) return values;
  const projected = !owner || owner.turnId === run.turnId
    ? preserveRunActivityNativeOrder(run.activityGroups, values) : values;
  return projected.map((group) => {
    const nativeItemId = normalizedResponseAnnotationItemId(group?.sourceItemId);
    if (!nativeItemId) return group;
    const items = (run.responseItems ?? []).filter(item => item.id === nativeItemId && item.turnId === run.turnId);
    const previous = (run.activityGroups ?? []).filter(candidate => candidate.id === group.id && candidate.sourceItemId === nativeItemId);
    if (items.length > 1 || previous.length > 1) return group;
    const captured = preferredResponseAnnotationTarget(previous[0]?.responseAnnotationTarget, items[0]?.responseAnnotationTarget);
    const target = preferredResponseAnnotationTarget(captured, group.responseAnnotationTarget);
    const exchangeAfterUser = group.exchangeAfterUser ?? (!previous[0]?.nativeOrder ? previous[0]?.exchangeAfterUser : null);
    return { ...group, ...(target ? { responseAnnotationTarget: target } : {}),
      ...(exchangeAfterUser ? { exchangeAfterUser } : {}) };
  });
}

export function retainPartialAnswerGroups(previous, groups, { preferRetained = false, retainCommentary = false } = {}) {
  if (!Array.isArray(previous)) return groups;
  const retained = previous.filter(group => group.sourceItemId && group.reasoning
    && (group.phase === "partial_answer" || (retainCommentary && group.phase === "commentary")));
  if (!retained.length) return groups;
  const next = [...groups];
  // A bounded or interrupted snapshot may omit an already observed item.
  // Use retained siblings to place it within the same turn.
  for (const group of retained) {
    const current = next.findIndex(candidate => candidate.id === group.id && candidate.sourceItemId === group.sourceItemId);
    if (current >= 0) {
      if (preferRetained) next[current] = { ...next[current], reasoning: group.reasoning };
      continue;
    }
    const position = previous.indexOf(group);
    const laterIds = new Set(previous.slice(position + 1).map(anchor => anchor.id));
    const precedingIds = new Set(previous.slice(0, position).map(anchor => anchor.id));
    const following = next.findIndex(candidate => laterIds.has(candidate.id));
    const preceding = next.findLastIndex(candidate => precedingIds.has(candidate.id));
    const owned = group.activities ?? [];
    const known = new Map(owned.filter(activity => activity.id).map(activity => [activity.id, activity]));
    // In a thin snapshot the retained tool marks where the partial's activity
    // list starts. Later tools in the same group follow it until the next group.
    const owner = next.findIndex((candidate, index) => index >= preceding && (following < 0 || index < following)
      && (index === preceding || (!candidate.sourceItemId && !candidate.reasoning && !candidate.phase))
      && candidate.activities?.some(activity => known.has(activity.id)));
    let activities = [];
    if (owner >= 0) {
      const observed = next[owner].activities;
      const split = observed.findIndex(activity => known.has(activity.id));
      activities = observed.slice(split);
      next[owner] = { ...next[owner], activities: observed.slice(0, split) };
    }
    // A tool still present in another observed group keeps that fresh
    // position. Retain the older copy only when it is absent from the snapshot.
    const observedElsewhere = new Set(next.flatMap(candidate => (candidate.activities ?? []).map(activity => activity.id)));
    activities = activities.map(activity => {
      const previousActivity = known.get(activity.id);
      if (!previousActivity) return activity;
      const { sourceItemId, nativeOrder, exchangeAfterUser, ...details } = previousActivity;
      return { ...details, ...(!nativeOrder && exchangeAfterUser ? { exchangeAfterUser } : {}), ...activity };
    });
    let before = activities.length;
    for (const activity of [...owned].reverse()) {
      const existing = activity.id ? activities.findIndex(candidate => candidate.id === activity.id) : -1;
      if (existing >= 0) before = existing;
      else if (!activity.id || !observedElsewhere.has(activity.id)) activities.splice(before, 0, activity);
    }
    const index = owner >= 0 ? owner + 1 : following >= 0 ? following : preceding >= 0 ? preceding + 1 : next.length;
    next.splice(index, 0, { ...group, activities });
  }
  return next;
}

export function replaceRunActivityGroups(run, groups) {
  if (!run) return [];
  const projected = preserveRunActivityAnnotationTargets(run, groups);
  run.activityGroups = retainPartialAnswerGroups(run.activityGroups, projected).map((group, index) => trackRunActivityEntry({
    id: String(group?.id ?? `group:${index}`),
    ...(normalizedResponseAnnotationTarget(group?.responseAnnotationTarget)
      ? { responseAnnotationTarget: normalizedResponseAnnotationTarget(group.responseAnnotationTarget) } : {}),
    ...(Object.hasOwn(group ?? {}, "exchangeAfterUser")
      ? { exchangeAfterUser: normalizedResponseAnnotationTarget(group.exchangeAfterUser) } : {}),
    ...(normalizedNativeTraceOrder(group?.nativeOrder) ? { nativeOrder: normalizedNativeTraceOrder(group.nativeOrder) } : {}),
    ...(normalizedResponseAnnotationItemId(group?.sourceItemId)
      ? { sourceItemId: normalizedResponseAnnotationItemId(group.sourceItemId) } : {}),
    reasoning: String(group?.reasoning ?? ""),
    ...(group?.phase === "commentary" || group?.phase === "partial_answer" ? { phase: group.phase } : {}),
    activities: (Array.isArray(group?.activities) ? group.activities : []).map((activity, activityIndex) => (
      trackRunActivityEntry(normalizedRunActivity(activity, `group:${index}:activity:${activityIndex}`))
    )),
  }));
  run.currentActivityGroupId = run.activityGroups.at(-1)?.id ?? null;
  trimRunActivityCollection(run.activityGroups, activityGroupBytes);
  return run.activityGroups;
}

export function appendRunActivity(run, activity = {}) {
  if (!run) return;
  if (!Array.isArray(run.activities)) run.activities = [];
  const normalized = normalizedRunActivity(
    activity,
    `${activity.type ?? "stage"}:${Date.now()}:${run.activities.length}`,
  );
  const { id } = normalized;
  const existing = run.activities.findIndex((entry) => entry.id === id);
  if (existing >= 0) run.activities[existing] = trackRunActivityEntry({ ...run.activities[existing], ...normalized });
  else run.activities.push(trackRunActivityEntry(normalized));
  trimRunActivityCollection(run.activities, activityEntryBytes);
  if (run.provider === "codex") {
    const groups = runActivityGroups(run);
    let group = groups.find((entry) => entry.activities.some((item) => item.id === id));
    if (!group) group = currentRunActivityGroup(run);
    const groupActivity = group.activities.findIndex((entry) => entry.id === id);
    if (groupActivity >= 0) group.activities[groupActivity] = trackRunActivityEntry({ ...group.activities[groupActivity], ...normalized });
    else group.activities.push(trackRunActivityEntry({ ...normalized }));
    trimUpdatedRunActivityGroups(groups, group);
  }
}

function codexItemFailed(item) {
  const status = String(item?.status ?? "").toLowerCase();
  return ["failed", "error", "declined", "rejected"].includes(status)
    || (Number.isInteger(item?.exitCode) && item.exitCode !== 0)
    || Boolean(item?.error);
}

function collabAgentDetail(item) {
  if (item?.type === "subAgentActivity") {
    return [item.agentPath, item.agentThreadId].map((value) => String(value ?? "").trim()).filter(Boolean).join(" · ").slice(0, 500);
  }
  const receivers = Array.isArray(item?.receiverThreadIds)
    ? item.receiverThreadIds.map((value) => String(value ?? "").trim()).filter(Boolean)
    : [];
  return [item?.model, item?.reasoningEffort, ...receivers].map((value) => String(value ?? "").trim()).filter(Boolean).join(" · ").slice(0, 500);
}

function completedWaitLabel(item) {
  const states = Object.values(item?.agentsStates ?? {}).map((state) => String(state?.status ?? ""));
  if (!states.length) return "Ожидание субагентов завершено";
  const completedCount = states.filter((status) => status === "completed").length;
  if (completedCount === 1 && states.length === 1) return "Субагент завершил работу";
  if (completedCount === states.length) return "Субагенты завершили работу";
  if (states.some((status) => status === "errored")) return "Субагент завершился с ошибкой";
  if (states.every((status) => ["interrupted", "shutdown", "notFound"].includes(status))) return "Субагенты остановлены";
  return "Ожидание субагентов завершено";
}

export function codexSubagentActivity(item, completed) {
  if (item?.type === "subAgentActivity") {
    const labels = {
      started: "Субагент начал работу",
      interacted: "Субагент взаимодействует",
      interrupted: "Субагент остановлен",
    };
    const label = labels[String(item.kind ?? "")];
    return label ? {
      type: "subagent",
      label,
      detail: collabAgentDetail(item),
      status: item.kind === "started" && !completed ? "running" : "completed",
    } : null;
  }
  if (item?.type !== "collabAgentToolCall") return null;

  const failed = item.status === "failed" || (completed && codexItemFailed(item));
  const finished = completed || item.status === "completed" || failed;
  const labels = {
    spawnAgent: ["Запускается субагент", "Субагент запущен", "Запуск субагента не удался"],
    sendInput: ["Отправляется сообщение субагенту", "Сообщение субагенту отправлено", "Сообщение субагенту не отправлено"],
    resumeAgent: ["Возобновляется субагент", "Субагент возобновлён", "Субагент не возобновлён"],
    wait: ["Ожидание субагентов", "Ожидание субагентов завершено", "Ожидание субагентов завершилось с ошибкой"],
    closeAgent: ["Останавливается субагент", "Субагент остановлен", "Субагент не остановлен"],
  };
  const variants = labels[String(item.tool ?? "")];
  if (!variants) return null;
  const completedLabel = item.tool === "wait" ? completedWaitLabel(item) : variants[1];
  return {
    type: "subagent",
    label: failed ? variants[2] : finished ? completedLabel : variants[0],
    detail: collabAgentDetail(item),
    status: failed ? "failed" : finished ? "completed" : "running",
  };
}

export function codexItemActivity(item, completed) {
  if (!item || typeof item !== "object") return null;
  const itemId = String(item.id ?? item.itemId ?? "").trim();
  const base = {
    id: `item:${itemId || `${item.type ?? "stage"}:${String(item.command ?? item.tool ?? "").slice(0, 80)}`}`,
    ...(normalizedResponseAnnotationItemId(itemId) ? { sourceItemId: itemId } : {}),
    status: completed ? "completed" : "running",
  };
  if (item.type === "commandExecution") {
    const failed = completed && codexItemFailed(item);
    const command = String(item.command ?? "").replace(/\s+/g, " ").slice(0, 500);
    const output = String(item.aggregatedOutput ?? "").trim().slice(-4_000);
    return {
      ...base,
      type: "command",
      label: failed ? "Команда завершилась с ошибкой" : completed ? "Команда выполнена" : "Выполняется команда",
      detail: [command, output].filter(Boolean).join("\n"),
      status: failed ? "failed" : base.status,
    };
  }
  if (item.type === "fileChange") {
    const failed = completed && codexItemFailed(item);
    const paths = (item.changes ?? item.files ?? [])
      .map((change) => String(change?.path ?? change ?? "").trim())
      .filter(Boolean);
    return {
      ...base,
      type: "file",
      label: failed ? "Изменение файлов не выполнено" : completed ? "Файлы изменены" : "Изменяются файлы",
      detail: paths.join(", ").slice(0, 500),
      status: failed ? "failed" : base.status,
    };
  }
  if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
    const tool = item.type === "mcpToolCall"
      ? `${item.server ?? "MCP"}/${item.tool ?? ""}`
      : String(item.tool ?? "Инструмент");
    return {
      ...base,
      type: "tool",
      label: completed ? "Инструмент завершён" : "Используется инструмент",
      detail: tool,
      status: item.error ? "failed" : base.status,
    };
  }
  if (item.type === "webSearch") {
    return {
      ...base,
      type: "tool",
      label: completed ? "Поиск завершён" : "Поиск в интернете",
      detail: String(item.query ?? "").slice(0, 500),
    };
  }
  if (item.type === "contextCompaction") {
    return {
      ...base,
      type: "compaction",
      label: completed ? "Контекст свёрнут" : "Сворачивается контекст",
    };
  }
  const subagent = codexSubagentActivity(item, completed);
  if (subagent) return { ...base, ...subagent };
  return null;
}

function mergeMatchingExchangePredecessors(left, right) {
  for (const key of ["clientUserMessageId", "sourceOccurrenceId", "itemId"]) {
    if (left?.[key] && right[key]) return left[key] === right[key] ? { ...left, ...right } : null;
  }
  return null;
}

/** Comparable native start positions refine the retained sequence. Legacy records keep their slots. */
export function turnActivitySeries({ activities, activityGroups, userMessages, messages }) {
  const groups = Array.isArray(activityGroups) ? activityGroups : [];
  const grouped = groups.some(group => group.activities?.length);
  const timeline = [];
  const series = new Map();
  if (!grouped && !activities?.length) return { timeline, series };
  const events = groups.flatMap((group, groupIndex) => [
    ...(String(group.reasoning ?? "").trim() ? [{ groupIndex, order: group.nativeOrder }] : []),
    ...(grouped ? (group.activities ?? []).map((activity, index) => ({
      activity, order: activity.nativeOrder, groupId: group.id ?? groupIndex, activityIndex: index,
    })) : []),
  ]);
  if (!grouped) events.push(...activities.map((activity, index) => ({
    activity, order: activity.nativeOrder, groupId: null, activityIndex: index,
  })));
  const sequences = new Map();
  for (const [slot, event] of events.entries()) {
    const { sequence, index } = event.order ?? {};
    if (!sequence || !Number.isSafeInteger(index)) continue;
    if (!sequences.has(sequence)) sequences.set(sequence, { entries: [], ordered: true });
    const position = sequences.get(sequence);
    if (position.entries.at(-1)?.index > index) position.ordered = false;
    position.entries.push({ slot, event, index });
  }
  for (const { entries, ordered } of sequences.values()) {
    if (ordered) continue;
    const sorted = entries.toSorted((a, b) => a.index - b.index);
    for (const [i, { slot }] of entries.entries()) events[slot] = sorted[i].event;
  }
  let pending = [];
  let anchor = null;
  const users = Array.isArray(userMessages) ? userMessages : Array.isArray(messages) ? messages : [];
  let precedingUser = normalizedResponseAnnotationTarget(users.find(user =>
    user?.role === "user" && user.providerAccepted !== false));
  const firstCallOccurrences = new Map();
  function flush() {
    if (!pending.length) return;
    // The address follows the first call. Growth of the series is checked by the separate page generation.
    const first = pending[0];
    const firstCall = JSON.stringify([first.groupId, first.activity.id ?? first.activityIndex]);
    const occurrence = firstCallOccurrences.get(firstCall) ?? 0;
    firstCallOccurrences.set(firstCall, occurrence + 1);
    const seriesId = createHash("sha256")
      .update(firstCall).update(":").update(String(occurrence))
      .digest("base64url");
    const clientId = anchor?.clientUserMessageId;
    // A provider item ID may be reused by another user message in the same turn.
    const placement = clientId && users.some(user =>
      user?.role === "user" && user.providerAccepted !== false && user.clientUserMessageId === clientId)
      ? { clientUserMessageId: clientId } : anchor;
    timeline.push({ seriesId, count: pending.length, ...(placement ? { exchangeAfterUser: placement } : {}) });
    series.set(seriesId, pending.map(event => event.activity));
    pending = [];
    anchor = null;
  }
  for (const event of events) {
    if (!event.activity) {
      if (event.groupIndex == null) continue;
      flush();
      timeline.push({ groupIndex: event.groupIndex });
      const observedUser = normalizedResponseAnnotationTarget(groups[event.groupIndex].exchangeAfterUser);
      if (observedUser) precedingUser = mergeMatchingExchangePredecessors(precedingUser, observedUser) ?? observedUser;
      continue;
    }
    const nextAnchor = normalizedResponseAnnotationTarget(event.activity.exchangeAfterUser);
    if (nextAnchor) {
      // A matching partial observation adds aliases without discarding the known user identity.
      const matching = mergeMatchingExchangePredecessors(precedingUser, nextAnchor);
      if (pending.length && precedingUser && !matching) flush();
      precedingUser = matching ?? nextAnchor;
      anchor = precedingUser;
    }
    pending.push(event);
  }
  flush();
  return { timeline, series };
}

/** Details stay on the run/turn. Chat projections carry descriptors, never action bodies. */
export function turnActivityPreview(turn = {}) {
  const { activities, activityGroups } = turn;
  const activityCount = Array.isArray(activities) ? activities.length : 0;
  const { timeline, series } = turnActivitySeries(turn);
  return {
    ...(activityCount ? { activityCount } : {}),
    ...(series.size ? { activityTimeline: timeline } : {}),
    ...(Array.isArray(activityGroups) && activityGroups.length ? {
      activityGroups: activityGroups.map(({ activities: entries, ...group }) => assistantTraceAnnotationPresentation({
        ...structuredClone(group),
        ...(entries?.length ? { activityCount: entries.length } : {}),
      })),
    } : {}),
  };
}
