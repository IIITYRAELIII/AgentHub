(function initializeMessageProjection(global) {
  "use strict";

  const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);
  const STATE_RANK = new Map([
    ["optimistic", 0],
    ["queued", 1],
    ["unknown", 2],
    ["active", 3],
    ["completed", 4],
    ["failed", 4],
    ["cancelled", 4],
  ]);

  function text(value) {
    return String(value ?? "").trim();
  }

  function providerTurnIdentity(value) {
    const provider = text(value?.provider).toLowerCase();
    const threadId = text(value?.threadId);
    const turnId = text(value?.turnId);
    return provider && threadId && turnId ? `${provider}\0${threadId}\0${turnId}` : "";
  }

  function submissionAliases(value) {
    if (text(value?.role) !== "user") return [];
    return [...new Set([
      text(value?.clientUserMessageId),
      text(value?.submissionId),
    ].filter(Boolean))].map((identity) => `submission\0${identity}`);
  }

  function providerEntityIdentity(value) {
    const turn = providerTurnIdentity(value);
    const role = text(value?.role);
    if (!turn || !role) return "";
    const itemId = text(value?.itemId);
    return itemId
      ? `provider-item\0${turn}\0${itemId}\0${role}`
      : `provider-turn\0${turn}\0${role}`;
  }

  function canonicalEntityIdentity(value) {
    const submission = submissionAliases(value)[0];
    if (submission) return submission;
    const provider = providerEntityIdentity(value);
    if (provider) return provider;
    const role = text(value?.role);
    const id = text(value?.id ?? value?.itemId);
    return role === "system" && id ? `system\0${id}` : "";
  }

  function entityAliases(value) {
    const aliases = submissionAliases(value);
    const turn = providerTurnIdentity(value);
    const role = text(value?.role);
    const providerEntity = providerEntityIdentity(value);
    if (providerEntity && !(role === "user" && aliases.length && !text(value?.itemId))) {
      aliases.push(providerEntity);
    }
    if (turn && ["agent", "assistant"].includes(role) && value?.kind !== "subagent"
      && !Number.isSafeInteger(value?.interruptedTranscriptIndex)) {
      aliases.push(`provider-turn\0${turn}\0agent-card`);
    }
    return [...new Set(aliases)];
  }

  function legacyOperationKindMigrationGuard(value) {
    // Removal condition: every persisted pre-UI-001 message and live snapshot
    // carries operationKind. This guard never defines entity identity.
    if (value?.maintenance === true || value?.kind === "maintenance") return "maintenance";
    if (["user", "agent", "assistant"].includes(text(value?.role))) return "user-turn";
    return "unknown";
  }

  function operationKind(value) {
    const explicit = text(value?.operationKind).toLowerCase();
    if (explicit) {
      return explicit;
    }
    return legacyOperationKindMigrationGuard(value);
  }

  function projectionState(value) {
    const explicit = text(value?.projectionState ?? value?.status).toLowerCase();
    if (["aborted", "interrupted", "canceled", "stopped"].includes(explicit)) return "cancelled";
    if (STATE_RANK.has(explicit)) return explicit;
    if (Number(value?.terminalRevision) > 0) return "completed";
    if (["final", "final_answer", "finalanswer"].includes(text(value?.phase ?? value?.responsePhase).toLowerCase())) {
      return "completed";
    }
    if (value?.activityUnknown === true) return "unknown";
    if (value?.running === true && operationKind(value) === "user-turn") return "active";
    return value?.projectionAuthority === "optimistic" ? "optimistic" : "unknown";
  }

  function terminalRevision(value) {
    const revision = Number(value?.terminalRevision);
    return Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
  }

  function isTerminal(value) {
    return TERMINAL_STATES.has(projectionState(value));
  }

  function historyFinalKey(message, legacyFinal) {
    if (message.role !== "agent" || message.kind === "subagent" || !text(message.itemId)
      || message.projectionAuthority !== "canonical" || message.projectionState !== "completed") return "";
    const identity = providerEntityIdentity(message);
    const revision = terminalRevision(message);
    if (message.terminalRevisionMigrationGuard && (!legacyFinal || revision !== Number(legacyFinal.revision)
      || providerTurnIdentity(message) !== providerTurnIdentity(legacyFinal))) return "";
    return identity && revision ? `${identity}\0${revision}` : "";
  }

  async function retainCompleteHistoryFinals(previous, incoming, legacyFinal) {
    if (!global.crypto?.subtle || !previous.length) return incoming;
    let previousByKey;
    return Promise.all(incoming.map(async message => {
      const originalHash = message.transportOriginalTextSha256;
      if (typeof originalHash !== "string" || !/^[a-f0-9]{64}$/u.test(originalHash)) return message;
      const key = historyFinalKey(message, legacyFinal);
      if (!key) return message;
      previousByKey ??= new Map(previous.map(final => [historyFinalKey(final, legacyFinal), final]));
      const retained = previousByKey.get(key);
      if (typeof retained?.text !== "string" || retained.transportOriginalTextSha256) return message;
      try {
        // Hash the JSON string on both sides, including escape sequences.
        const encoded = new TextEncoder().encode(JSON.stringify(retained.text));
        const digest = new Uint8Array(await global.crypto.subtle.digest("SHA-256", encoded));
        const actualHash = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
        if (actualHash !== originalHash) return message;
        const { transportOriginalTextSha256: _proof, ...projected } = message;
        return { ...projected, text: retained.text };
      } catch {
        return message;
      }
    }));
  }

  function authorityRank(value) {
    const authority = text(value?.projectionAuthority).toLowerCase();
    return authority === "canonical" ? 3 : authority === "terminal" ? 2 : authority === "live" ? 1 : 0;
  }

  function preserveIdentityAliases(current, incoming) {
    return normalizeSubmissionTiming({
      ...current,
      ...(!text(current?.clientUserMessageId) && text(incoming?.clientUserMessageId)
        ? { clientUserMessageId: incoming.clientUserMessageId }
        : {}),
      ...(!text(current?.submissionId) && text(incoming?.submissionId)
        ? { submissionId: incoming.submissionId }
        : {}),
    }, current, incoming);
  }

  function normalizeSubmissionTiming(value, current = null, incoming = null) {
    if (text(value?.role) !== "user") return value;
    value = projectTrustedInterstreamBody(value);
    const currentCanonicalSubmittedAt = authorityRank(current) >= 3 ? text(current?.submittedAt) : "";
    const incomingCanonicalSubmittedAt = authorityRank(incoming) >= 3 ? text(incoming?.submittedAt) : "";
    const submittedAt = currentCanonicalSubmittedAt
      || incomingCanonicalSubmittedAt
      || text(current?.submittedAt)
      || text(incoming?.submittedAt)
      || text(value?.submittedAt)
      || text(current?.time)
      || text(incoming?.time)
      || text(value?.time);
    const startedAt = text(value?.startedAt) || text(incoming?.startedAt) || text(current?.startedAt);
    return {
      ...value,
      ...(submittedAt ? { submittedAt, time: submittedAt } : {}),
      ...(startedAt ? { startedAt } : {}),
    };
  }

  function projectTrustedInterstreamBody(value) {
    const origin = value?.origin;
    if (value?.kind !== "interstream" || !origin
      || !["workspaceId", "workspaceName", "streamId", "streamName"].every((field) => text(origin[field]))) return value;
    const match = /^<agent-hub-stream-message>\s*([\s\S]*?)\s*<\/agent-hub-stream-message>\s*([\s\S]+)$/u.exec(text(value.text));
    if (!match) return value;
    let envelope;
    try { envelope = JSON.parse(match[1]); } catch { return value; }
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return value;
    const fields = ["workspaceId", "workspaceName", "streamId", "streamName", "provider", "model", "sourceThreadId", "requestId"];
    if (!fields.every((field) => text(envelope[field]) === text(origin[field]))) return value;
    const clientId = text(value.clientUserMessageId ?? value.submissionId);
    if (clientId && (!text(origin.requestId) || clientId !== `mcp:${text(origin.requestId)}`)) return value;
    return { ...value, text: text(match[2]) };
  }

  function mergeFailedTurnDetails(winner, other, sameRevision) {
    const turn = providerTurnIdentity(winner);
    if (!turn || turn !== providerTurnIdentity(other) || winner.role !== "agent" || other.role !== "agent"
      || winner.kind === "subagent" || other.kind === "subagent" || projectionState(winner) !== "failed") return winner;
    const retained = sameRevision && projectionState(other) === "failed"
      && !winner.terminalRevisionMigrationGuard && !other.terminalRevisionMigrationGuard ? other : null;
    const retainedText = !text(winner.text) && (projectionState(other) === "failed" || other.phase === "commentary")
      ? other.text : "";
    return {
      ...winner,
      terminalFailureCode: winner.terminalFailureCode ?? retained?.terminalFailureCode,
      terminalFailureDetail: winner.terminalFailureDetail ?? retained?.terminalFailureDetail,
      ...(retainedText ? { text: retainedText, phase: other.phase, traceOnly: other.traceOnly } : {}),
    };
  }

  function reduceProjectionEntity(current, incoming) {
    if (!current) return normalizeSubmissionTiming({ ...incoming }, null, incoming);
    const currentTerminal = isTerminal(current);
    const incomingTerminal = isTerminal(incoming);
    if (currentTerminal && !incomingTerminal) return preserveIdentityAliases(current, incoming);
    if (currentTerminal && incomingTerminal) {
      const currentRevision = terminalRevision(current);
      const incomingRevision = terminalRevision(incoming);
      if (currentRevision > 0 && incomingRevision === 0) {
        return preserveIdentityAliases(current, incoming);
      }
      if (currentRevision && incomingRevision && incomingRevision < currentRevision) {
        return preserveIdentityAliases(current, incoming);
      }
      if (incomingRevision === currentRevision && authorityRank(incoming) < authorityRank(current)) {
        return mergeFailedTurnDetails(preserveIdentityAliases(current, incoming), incoming, currentRevision > 0);
      }
    }
    if (!currentTerminal && !incomingTerminal) {
      const currentRank = STATE_RANK.get(projectionState(current)) ?? 0;
      const incomingRank = STATE_RANK.get(projectionState(incoming)) ?? 0;
      if (incomingRank < currentRank) {
        return preserveIdentityAliases(current, incoming);
      }
    }
    const merged = { ...current, ...incoming };
    if (current.terminalFailureCode || incoming.terminalFailureCode
      || current.terminalFailureDetail || incoming.terminalFailureDetail || projectionState(incoming) === "failed") {
      delete merged.terminalFailureCode;
      delete merged.terminalFailureDetail;
      const currentRevision = terminalRevision(current);
      const winner = mergeFailedTurnDetails(incoming, current, currentRevision > 0 && currentRevision === terminalRevision(incoming));
      if (winner.terminalFailureCode) merged.terminalFailureCode = winner.terminalFailureCode;
      if (winner.terminalFailureDetail) merged.terminalFailureDetail = winner.terminalFailureDetail;
      if (winner.text !== incoming.text) {
        merged.text = winner.text;
        merged.phase = winner.phase;
        merged.traceOnly = winner.traceOnly;
      }
    }
    return normalizeSubmissionTiming(merged, current, incoming);
  }

  function visibleProjectionEntity(value) {
    const kind = operationKind(value);
    if (kind === "user-turn" || kind === "unknown") return true;
    return text(value?.role) === "system" && projectionState(value) !== "active";
  }

  function projectCanonicalMessages(messages) {
    const records = new Map();
    const aliases = new Map();
    const order = [];
    for (const incoming of Array.isArray(messages) ? messages : []) {
      const incomingAliases = entityAliases(incoming);
      const linkedKeys = [...new Set(incomingAliases.map((alias) => aliases.get(alias)).filter(Boolean))];
      let key = linkedKeys[0] || canonicalEntityIdentity(incoming);
      if (!key) continue;
      if (!records.has(key)) order.push(key);
      for (const linkedKey of linkedKeys.slice(1)) {
        records.set(key, reduceProjectionEntity(records.get(key), records.get(linkedKey)));
        records.delete(linkedKey);
        for (const [alias, aliasKey] of aliases) {
          if (aliasKey === linkedKey) aliases.set(alias, key);
        }
        const position = order.indexOf(linkedKey);
        if (position >= 0) order.splice(position, 1);
      }
      records.set(key, reduceProjectionEntity(records.get(key), incoming));
      for (const alias of incomingAliases) aliases.set(alias, key);
    }
    return order.map((key) => records.get(key)).filter(visibleProjectionEntity);
  }

  function isUserRunningProjection(value) {
    return operationKind(value) === "user-turn" && projectionState(value) === "active" && !isTerminal(value);
  }

  function userRunActivity(run) {
    const owned = Boolean(run) && operationKind(run) === "user-turn" && !isTerminal(run)
      && (isUserRunningProjection(run) || run.activityUnknown === true);
    const unknown = owned && run.activityUnknown === true;
    // Occupancy begins before turn/start returns. Only an explicit exact-turn
    // provider marker can end preparation for a run carrying that marker.
    // Retained runs without providerStart keep their existing legacy authority.
    const turnId = text(run?.turnId);
    const providerStart = run?.providerStart;
    const preparing = owned && !unknown && (!turnId || (providerStart && !(
      text(providerStart.turnId) === turnId
      && ["accepted-awaiting-first-event", "observed"].includes(text(providerStart.state))
    )));
    return { running: owned && !unknown && !preparing, canStop: owned, unknown,
      ...(preparing ? { preparing: true } : {}) };
  }

  function prependOlderHistory(previous, older) {
    const seen = new Set(previous.map((message) => message.id));
    const uniqueOlder = [];
    for (const message of older) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      uniqueOlder.push(message);
    }
    return projectCanonicalMessages([...uniqueOlder, ...previous]);
  }

  global.AgentHubMessageProjection = Object.freeze({
    userRunActivity,
    canonicalEntityIdentity,
    isUserRunningProjection,
    legacyOperationKindMigrationGuard,
    operationKind,
    projectCanonicalMessages,
    prependOlderHistory,
    projectionState,
    providerTurnIdentity,
    reduceProjectionEntity,
    retainCompleteHistoryFinals,
    submissionAliases,
  });
})(globalThis);
