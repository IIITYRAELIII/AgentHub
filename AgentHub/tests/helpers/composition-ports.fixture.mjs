import assert from "node:assert/strict";
import { registerHooks } from "node:module";

let sequence = 0;

// Execute the unchanged phase with controlled direct dependency ports. Captured
// callbacks are real phase closures; production source is never parsed or sliced.
export async function importCompositionWithPorts(moduleUrl, modules) {
  const id = `hub345-composition-${++sequence}`;
  const target = new URL(moduleUrl);
  target.searchParams.set("fixture", id);
  const ports = new Map(Object.entries(modules).map(([specifier, exports]) => [new URL(specifier, moduleUrl).href, exports]));
  globalThis[id] = Object.fromEntries(ports);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === target.href) {
        const key = new URL(specifier, moduleUrl).href;
        if (ports.has(key)) return { url: `fixture:${id}:${encodeURIComponent(key)}`, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      const prefix = `fixture:${id}:`;
      if (!url.startsWith(prefix)) return next(url, context);
      const key = decodeURIComponent(url.slice(prefix.length));
      return { format: "module", shortCircuit: true, source: Object.keys(ports.get(key)).map((name) => (
        `export const ${name} = globalThis[${JSON.stringify(id)}][${JSON.stringify(key)}][${JSON.stringify(name)}];`
      )).join("\n") };
    },
  });
  try { return await import(target.href); }
  finally { hook.deregister(); delete globalThis[id]; }
}

export function boundPort() {
  let owner;
  return {
    bind(value) {
      if (owner) throw new Error("Composition port was bound twice");
      owner = value;
      return owner;
    },
    get value() {
      if (!owner) throw new Error("Composition port was used before binding");
      return owner;
    },
  };
}

export async function captureClientRuntimeOptions({ root = "fixture", config = {}, infrastructure = {} } = {}) {
  const noop = () => {};
  const reached = new Error("client runtime captured");
  let options;
  await assert.rejects(importCompositionWithPorts(
    new URL("../../src/composition/agent-hub-composition.mjs", import.meta.url), {
      "../infrastructure/filesystem/config.mjs": { canonicalizeProjectRoots: noop, AGENT_HUB_ROOT: root,
        loadConfig: () => ({ provider: "codex", miniApp: { enabled: false }, codexRpcTimeoutSeconds: 1, ...config }) },
      "../providers/claude/claude-run-io.mjs": { stopProcessTree: noop },
      "../providers/codex/codex-settings.mjs": { CODEX_COLLABORATION_MODE_LABELS: {}, CODEX_COLLABORATION_MODES: [],
        CODEX_REASONING_EFFORTS: [], CODEX_REASONING_LABELS: {} },
      "../../send-message.mjs": { resolveChatId: noop },
      "../../codex-stop-hook-launcher.mjs": { runtimeCommandRoot: () => root },
      "../providers/codex/codex-approvals.mjs": { formatPermissionsApproval: noop, parseApprovalCallback: noop },
      "../infrastructure/filesystem/runtime-layout.mjs": { defaultRuntimeRoot: () => root },
      "../interfaces/web/local-web-auth.mjs": { ensureLocalWebSecret: noop },
      "../interfaces/web/server-page.mjs": { agentHubAutostartShortcut: noop },
      "./hub-static-settings.mjs": { createHubStaticSettings: () => ({}) },
      "./infrastructure-composition.mjs": { createHubInfrastructure: () => ({
        commandTraceService: { measureBestEffort: (_input, action) => action() }, ...infrastructure,
      }) },
      "./command-trace-composition.mjs": { measureStartupBeforeTrace: async (_stage, action) => ({ value: await action(), record: noop }) },
      "./state-composition.mjs": { createStateComposition: () => ({ selectionStore: {}, agentPreferences: {} }) },
      "../application/provider-model-catalog-service.mjs": { ProviderModelCatalogService: class {} },
      "./agent-hub-deferred-ports.mjs": { createAgentHubDeferredPorts: () => ({ ports: {}, api: {} }) },
      "./provider-application-composition.mjs": { createProviderApplicationComposition: () => ({}) },
      "./client-runtime-composition.mjs": { createClientRuntimeComposition: value => { options = value; throw reached; } },
      "./interaction-shell-phase-composition.mjs": { configureMcpTaskLauncher: noop, createInteractionShellPhase: noop },
      "./execution-bootstrap-phase-composition.mjs": { createExecutionBootstrapPhase: noop },
      "../runtime/hub-session-state.mjs": { HubSessionState: class {} },
    }), error => error === reached);
  return options;
}
