import { visibleCodexAssistantText } from "../domain/codex-response-annotation.mjs";
import { interfaceLocalization } from "../../assets/web-app/interface-language/index.mjs";

export class RunProgressPresentation {
  constructor({
    telegramLimit,
    claudeModelLabels,
    codexReasoningLabels,
    codexModelLabel,
    taskExecutionRuntimeLabel,
    formatProgressHeading,
    formatProgressHeartbeat,
    showProject,
    taskTitle,
    projectName,
    currentCodexModel,
    currentClaudeModel,
    currentCodexReasoning,
    currentClaudeReasoning,
    taskExecutionOwners,
    getInterfaceLanguage = () => "ru",
  }) {
    this.telegramLimit = telegramLimit;
    this.claudeModelLabels = claudeModelLabels;
    this.codexReasoningLabels = codexReasoningLabels;
    this.codexModelLabel = codexModelLabel;
    this.taskExecutionRuntimeLabel = taskExecutionRuntimeLabel;
    this.formatProgressHeading = formatProgressHeading;
    this.formatProgressHeartbeat = formatProgressHeartbeat;
    this.showProject = showProject;
    this.taskTitle = taskTitle;
    this.projectName = projectName;
    this.currentCodexModel = currentCodexModel;
    this.currentClaudeModel = currentClaudeModel;
    this.currentCodexReasoning = currentCodexReasoning;
    this.currentClaudeReasoning = currentClaudeReasoning;
    this.taskExecutionOwners = taskExecutionOwners;
    this.getInterfaceLanguage = getInterfaceLanguage;
  }

  heading(run, done = false) {
    const { text } = interfaceLocalization.forLocale(this.getInterfaceLanguage());
    const fallbackModel = run?.provider === "claude"
      ? this.claudeModelLabels[this.currentClaudeModel()]
      : this.codexModelLabel(this.currentCodexModel());
    const reasoningId = run?.provider === "claude"
      ? this.currentClaudeReasoning()
      : this.currentCodexReasoning();
    const fallbackReasoning = this.codexReasoningLabels[reasoningId];
    const runtime = run?.appServer ?? (
      run?.provider === "codex"
        ? this.taskExecutionRuntimeLabel(run?.executionOwner ?? (
          run?.observer
            ? this.taskExecutionOwners.VSCODE
            : this.taskExecutionOwners.HUB
        ))
        : run?.observer
          ? text("telegram.progress.externalClaude")
          : this.taskExecutionRuntimeLabel(this.taskExecutionOwners.HUB)
    );
    return this.formatProgressHeading({
      done,
      provider: run?.provider === "claude" ? "Claude Code" : "Codex",
      model: run?.observer ? run.model || null : run?.model ?? fallbackModel,
      reasoning: run?.observer
        ? run.reasoning || text("telegram.progress.connectedTurn")
        : run?.reasoning ?? fallbackReasoning,
      runtime,
      task: this.taskTitle(run),
      project: this.showProject() ? this.projectName(run) : null,
    });
  }

  render(run, done = false) {
    const { text, activityText } = interfaceLocalization.forLocale(this.getInterfaceLanguage());
    const parts = [this.heading(run, done), run?.progressStage
      ? activityText(run.progressStage) : text("telegram.progress.running")];
    if (done) return parts.join("\n\n").slice(0, this.telegramLimit);
    if (Number(run?.activeTurnCount) > 1) {
      parts.push(text("telegram.progress.activeTurns", { count: Number(run.activeTurnCount) }));
    }
    const heartbeat = this.formatProgressHeartbeat(run, { language: this.getInterfaceLanguage() });
    if (heartbeat) parts.push(heartbeat);
    if (run?.progressReasoning?.trim()) {
      const reasoning = run.progressReasoning.trim();
      parts.push(`💭 ${reasoning.length > 900 ? `…${reasoning.slice(-900)}` : reasoning}`);
    }
    if (run?.responseText?.trim()) {
      const answer = visibleCodexAssistantText(run.responseText).trim();
      parts.push(text("telegram.progress.partialAnswer", { answer: answer.length > 2400 ? `…${answer.slice(-2400)}` : answer }));
    }
    return parts.join("\n\n").slice(0, this.telegramLimit);
  }
}
