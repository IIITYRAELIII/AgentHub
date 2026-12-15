import { buildCodexDeveloperInstructions } from "../providers/codex/codex-settings.mjs";

async function readHubInstructionLayers({
  provider,
  threadId,
  streamId,
  workspaceCatalogStore,
  preTurnInstructions,
}) {
  const rules = streamId
    ? workspaceCatalogStore.developerRulesForStream?.(streamId)
    : threadId
      ? workspaceCatalogStore.developerRulesForThread?.({ provider, threadId })
      : null;
  const shared = await preTurnInstructions.snapshot();
  return {
    guide: shared.guide.content,
    guideDisabled: shared.guide.disabled === true,
    global: shared.global.content,
    folder: rules?.folder?.content,
    workspace: rules?.workspace?.content,
    stream: rules?.stream?.content,
  };
}

async function buildHubTurnInstructions(scope, turnContext) {
  const layers = await readHubInstructionLayers(scope);
  const content = buildCodexDeveloperInstructions({ ...layers, context: turnContext?.() });
  if (scope.provider !== "opencode") return content;
  return [
    "This complete Agent Hub instruction snapshot replaces earlier Hub snapshots, including removed rules.",
    "Use only tools actually available in this OpenCode session. Codex-specific tool instructions apply only to Codex.",
    content,
  ].join("\n\n");
}

export function resolveHubDeveloperInstructions({ hubMcpService, ...scope }) {
  const { provider, threadId, streamId } = scope;
  return buildHubTurnInstructions(scope, () => {
    const context = hubMcpService.developerContext({ provider, threadId, streamId });
    if (streamId && !String(context ?? "").trim()) {
      throw new Error("Agent Hub could not inject the current Stream MCP context");
    }
    return context;
  });
}

export function resolveOpenCodeSystemInstructions(scope) {
  return buildHubTurnInstructions({ ...scope, provider: "opencode" });
}

export async function previewHubDeveloperInstructions({ streamId, workspaceCatalogStore, preTurnInstructions }) {
  const stream = workspaceCatalogStore.stream(streamId);
  if (!stream) throw new Error("Поток не найден.");
  const provider = workspaceCatalogStore.activeThread(streamId)?.provider ?? stream.settings?.provider ?? "codex";
  const scope = { streamId, provider, workspaceCatalogStore, preTurnInstructions };
  // MCP capabilities and per-turn metadata are created at dispatch.
  const content = await buildHubTurnInstructions(scope);
  return { streamId, provider, content };
}
