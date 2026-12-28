import { unlink } from "node:fs/promises";
import { codexTerminalFailureFields } from "../domain/provider-terminal-failure.mjs";

import { isClaudeCompactionRun } from "../domain/claude-context-maintenance.mjs";
import { claudeFailureMessage, formatClaudeUsage } from "./claude/claude.mjs";
import { TASK_EXECUTION_OWNERS } from "../domain/task-execution-owner.mjs";
import { rememberProviderRunTerminalStatus } from "../domain/provider-run-terminal.mjs";
import { measureCodexTerminalPhase } from "./codex/codex-terminal-trace.mjs";

function requiredFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} is required`);
  return value;
}

export class CodexCompletionService {
  #d;

  constructor(dependencies = {}) {
    for (const name of [
      "runForTask", "consumeTracker", "waitForCompletion", "finalizeDelivery", "finishProgress",
      "completedAnswer", "rememberSeenTurn", "rememberLastMessage",
    ]) requiredFunction(dependencies[name], name);
    this.#d = dependencies;
  }

  async completeObserved(run, { snapshot, answer, deliver, completedTurnId, tracker }) {
    rememberProviderRunTerminalStatus(run, snapshot?.status ?? "completed");
    run.status = "finishing";
    await this.#d.rememberSeenTurn(run, completedTurnId);
    this.#rememberTerminalAnswer(run, completedTurnId, answer, snapshot);
    let resolvedTracker = tracker ?? this.#d.consumeTracker(completedTurnId);
    if (run.executionOwner !== TASK_EXECUTION_OWNERS.HUB) {
      const hooked = await this.#d.waitForCompletion({
        provider: "codex",
        threadId: run.threadId,
        turnId: completedTurnId,
      });
      if (hooked?.usageReported || Number(hooked?.estimatedCredits) > 0) {
        resolvedTracker = {
          usage: hooked.usage,
          reported: hooked.usageReported === true,
          ...(hooked.imageGenerationCount > 0 ? { imageGenerationCount: hooked.imageGenerationCount } : {}),
          estimatedCredits: hooked.estimatedCredits,
          estimateKind: hooked.estimateKind,
          model: hooked.model,
          serviceTier: hooked.serviceTier,
          skillsUsed: hooked.skillsUsed,
          mcpCalls: hooked.mcpCalls,
          toolMetricsKnown: hooked.toolMetricsKnown,
        };
      } else if (hooked?.imageGenerationCount > 0) {
        resolvedTracker = { ...resolvedTracker, imageGenerationCount: hooked.imageGenerationCount };
      }
    }
    return this.#d.finalizeDelivery(run, {
      answer,
      turnId: completedTurnId,
      status: snapshot?.status ?? "completed",
      ...codexTerminalFailureFields(snapshot),
      tracker: resolvedTracker,
      deliver,
      silent: run.displayRequested !== true,
      description: "финальный ответ наблюдаемого хода",
    });
  }

  async finishManagedSnapshot(run, snapshot) {
    if (this.#d.runForTask(run) !== run || run.status !== "running") return;
    rememberProviderRunTerminalStatus(run, snapshot?.status ?? "completed");
    run.status = "finishing";
    const completedTurnId = run.turnId;
    const answer = String(snapshot?.finalAnswer ?? "").trim()
      || String(snapshot?.answer ?? "").trim()
      || run.responseText.trim()
      || (snapshot?.status === "failed" ? "" : "Ход завершён без текстового ответа.");
    this.#rememberTerminalAnswer(run, completedTurnId, answer, snapshot);
    const tracker = this.#d.consumeTracker(completedTurnId);
    const forceSpeechButton = await this.#releaseTurnResources(completedTurnId);
    await this.#d.finishProgress(run, snapshot?.stage ?? "Поток завершён.");
    await this.#d.finalizeDelivery(run, {
      answer,
      turnId: completedTurnId,
      status: snapshot?.status ?? "completed",
      ...codexTerminalFailureFields(snapshot),
      tracker,
      forceSpeechButton,
      description: "восстановленный финальный ответ Codex",
    });
  }

  async completeManaged(run, {
    snapshot = null,
    eventTurn = null,
    completedTurnId = eventTurn?.id ?? run?.turnId,
  } = {}) {
    if (snapshot) return this.finishManagedSnapshot(run, snapshot);
    if (this.#d.runForTask(run) !== run || run.status !== "running") return;
    rememberProviderRunTerminalStatus(run, eventTurn?.status ?? "completed");
    run.status = "finishing";
    const status = eventTurn?.status ?? "completed";
    let failure = codexTerminalFailureFields(eventTurn, status);
    let emptyFinal;
    const measure = (stage, operation) => measureCodexTerminalPhase(
      this.#d.commandTrace, run, completedTurnId, stage, operation,
    );
    const answer = await measure("codex-terminal-answer-read", () => this.#d.completedAnswer(
      run, completedTurnId, eventTurn, {
        measure,
        onEmptyFinal: (proof) => { emptyFinal = proof; },
        onFailure: (reason) => { failure = { ...reason, ...failure }; },
      },
    )) || (status === "failed"
      ? run.responseText?.trim() || ""
      : `Поток завершён: ${status}`);
    this.#rememberTerminalAnswer(run, completedTurnId, answer, eventTurn);
    const tracker = this.#d.consumeTracker(completedTurnId);
    const forceSpeechButton = await measureCodexTerminalPhase(
      this.#d.commandTrace, run, completedTurnId, "codex-terminal-resource-release",
      () => this.#releaseTurnResources(completedTurnId),
    );
    await measureCodexTerminalPhase(
      this.#d.commandTrace, run, completedTurnId, "codex-terminal-progress-finish",
      () => this.#d.finishProgress(
        run,
        status === "failed"
          ? "Поток завершился с ошибкой."
          : "Поток завершён.",
      ),
    );
    return this.#d.finalizeDelivery(run, {
      answer,
      turnId: completedTurnId,
      status,
      ...failure,
      tracker,
      forceSpeechButton,
      description: "финальный ответ Codex",
      ...(emptyFinal ? { emptyFinal } : {}),
    });
  }

  #rememberTerminalAnswer(run, turnId, answer, completion = null) {
    if (completion?.status === "failed") return;
    const completedAtMs = Number(run?.providerStart?.completedAtMs);
    const updatedAt = completion?.completedAt
      ?? (Number.isFinite(completedAtMs) ? new Date(completedAtMs).toISOString() : null);
    this.#d.rememberLastMessage({ ...run, turnId }, answer, { updatedAt });
  }

  async #releaseTurnResources(turnId) {
    const files = this.#d.temporaryFiles.get(turnId) ?? [];
    this.#d.temporaryFiles.delete(turnId);
    const forceSpeechButton = this.#d.speechButtons.get(turnId) ?? false;
    this.#d.speechButtons.delete(turnId);
    await Promise.all(files.map((file) => (this.#d.removeFile ?? ((value) => unlink(value).catch(() => {})))(file)));
    return forceSpeechButton;
  }
}

export class ClaudeCompletionService {
  #d;

  constructor(dependencies = {}) {
    for (const name of [
      "runForTask", "isSelectedRun", "reindexRun", "setSelectedThread", "saveState",
      "finishProgress", "persistHistory", "projectWorkLog", "finalizeDelivery",
    ]) requiredFunction(dependencies[name], name);
    this.#d = dependencies;
  }

  async completeObserved(run, { snapshot, answer, deliver }) {
    const terminalStatus = rememberProviderRunTerminalStatus(
      run,
      snapshot?.cancelled === true ? "aborted" : snapshot?.status ?? "completed",
    );
    await this.#d.projectWorkLog(run, {
      answer,
      status: terminalStatus,
      snapshot,
    }).catch((error) => {
      this.#d.logError?.(`Cannot update journal for observed Claude turn ${run.turnId}:`, error.message);
    });
    return this.#d.finalizeDelivery(run, {
      answer,
      deliver,
      silent: run.displayRequested !== true,
      description: "финальный ответ наблюдаемого хода",
    });
  }

  async completeManaged(run, { spawnError = null, result, errorText = "", exitCode = null } = {}) {
    if (!run) return;
    // Свёртка контекста — служебный ход Hub: у неё нет ответа, поэтому она не
    // попадает ни в историю задачи, ни в доставку.
    if (isClaudeCompactionRun(run)) return this.#completeCompaction(run);
    const turnId = run.turnId;
    const files = this.#d.temporaryFiles.get(turnId) ?? run.claudeTemporaryFiles ?? [];
    this.#d.temporaryFiles.delete(turnId);
    run.claudeTemporaryFiles = [];
    await Promise.all(files.map((file) => (this.#d.removeFile ?? ((value) => unlink(value).catch(() => {})))(file)));
    const forceSpeechButton = run.claudeForceSpeechButton === true;
    try {
      if (spawnError) throw spawnError;
      if (!result) {
        throw new Error(claudeFailureMessage(null, { streamFailureText: run.claudeFailureText, errorText, exitCode })
          || "Claude Code завершился, не вернув результат");
      }
      if (result.session_id) {
        const previousThreadId = run.threadId;
        const wasSelected = this.#d.isSelectedRun(run);
        run.threadId = result.session_id;
        run.sessionId = result.session_id;
        if (!run.taskTitle || ["Новая задача Claude", "Новый поток Claude"].includes(run.taskTitle)) {
          run.taskTitle = `Сессия Claude · ${result.session_id.slice(0, 8)}`;
        }
        this.#d.reindexRun(run, { threadId: previousThreadId });
        if (wasSelected) this.#d.setSelectedThread(result.session_id, run.taskTitle);
        await this.#d.saveState();
      }
      const failed = (exitCode !== null && exitCode !== 0) || result.is_error === true;
      rememberProviderRunTerminalStatus(run, failed ? "failed" : "completed");
      const answer = failed
        ? claudeFailureMessage(result, { streamFailureText: run.claudeFailureText, errorText, exitCode })
        : String(result.result ?? "").trim() || "Поток завершён.";
      const response = failed && answer ? `Ошибка Claude Code: ${answer}` : answer;
      if (failed) this.#d.logError?.(`Claude turn ${run.turnId ?? "unknown"} failed${answer ? `: ${answer}` : ""}`);
      await this.#d.finishProgress(run, failed ? response || "Ошибка Claude Code" : "Поток завершён.");
      await this.#persistAndDeliver(run, {
        response: failed && run.responseText?.trim() ? run.responseText : response,
        status: failed ? "failed" : "completed",
        terminalFailureDetail: failed ? answer : null,
        result,
        message: `${response || "Ошибка Claude Code"}\n\n${formatClaudeUsage(result)}`,
        speechText: answer,
        forceSpeechButton,
        description: "финальный ответ Claude",
      });
    } catch (error) {
      rememberProviderRunTerminalStatus(run, "failed");
      const detail = claudeFailureMessage(null, { errorText: error.message, exitCode });
      const answer = detail ? `Ошибка Claude Code: ${detail}` : "";
      const message = answer || "Ошибка Claude Code";
      await this.#d.finishProgress(run, message);
      await this.#persistAndDeliver(run, {
        response: run.responseText?.trim() || answer,
        status: "failed",
        terminalFailureDetail: detail,
        message,
        description: "ошибка Claude",
      });
    }
  }

  async #completeCompaction(run) {
    try {
      this.#d.settleCompaction?.(run);
    } catch (error) {
      this.#d.logError?.(`Cannot settle Claude context compaction ${run.turnId}:`, error.message);
    }
    await this.#d.completeMaintenanceRun?.(run);
  }

  async #persistAndDeliver(run, options) {
    const terminalStatus = rememberProviderRunTerminalStatus(run, options.status);
    await this.#d.persistHistory(run, {
      answer: options.response, status: terminalStatus, active: false,
      ...(options.terminalFailureDetail ? { terminalFailureDetail: options.terminalFailureDetail } : {}),
    });
    await this.#d.projectWorkLog(run, {
      answer: options.response,
      status: terminalStatus,
      result: options.result,
    }).catch((error) => {
      this.#d.logError?.(`Cannot update journal for Claude turn ${run.turnId}:`, error.message);
    });
    await this.#d.finalizeDelivery(run, {
      answer: options.response,
      message: options.message,
      speechText: options.speechText,
      forceSpeechButton: options.forceSpeechButton,
      description: options.description,
    });
  }
}
