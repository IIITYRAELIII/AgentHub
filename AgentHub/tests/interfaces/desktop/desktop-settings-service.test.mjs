import assert from "node:assert/strict";
import test from "node:test";
import { DesktopSettingsService } from "../../../src/interfaces/desktop/desktop-settings-service.mjs";
import { AgentPreferencesStore } from "../../../src/application/agent-preferences-store.mjs";
import { HubRuntimeStateCoordinator } from "../../../src/application/hub-runtime-state-coordinator.mjs";
import { createVoiceDictationService } from "../../../src/application/voice-dictation-service.mjs";

function sharedSettingDependencies(saveState, snapshot) {
  const noop = () => {};
  return {
    isSelected: () => false, selectedTask: () => ({}), switchProvider: noop, isCodex: noop,
    threadId: noop, isCompacting: noop, switchCodexModel: noop, switchClaudeModel: noop,
    updateCodexThreadSettings: noop, createCodexThread: noop, saveState,
    getCodexReasoning: noop, setCodexReasoning: noop, getClaudeReasoning: noop, setClaudeReasoning: noop,
    getCodexMode: noop, setCodexMode: noop, getClaudeMode: noop, setClaudeMode: noop,
    getAutoApprove: noop, setAutoApprove: noop, getIncludeClaudeUsage: noop, setIncludeClaudeUsage: noop,
    getActivityRecentMinutes: noop, setActivityRecentMinutes: noop, getStreamOrderMode: noop, setStreamOrderMode: noop,
    getStreamCardWidthMode: noop, setStreamCardWidthMode: noop, getStreamCardFixedWidth: noop, setStreamCardFixedWidth: noop,
    getStreamCardGapEnabled: noop, setStreamCardGapEnabled: noop,
    getPinnedWorkspaceStreams: noop, setPinnedWorkspaceStreams: noop,
    getQuickMessages: noop, setQuickMessages: noop, getQuickMessageActionMode: noop, setQuickMessageActionMode: noop,
    projectUsage: noop, findProjectIndex: noop, switchProject: noop, snapshot,
  };
}

test("Desktop settings service saves the dictation language independently of Stream selection", async () => {
  let preferences = new AgentPreferencesStore({ normalizeCodexModel: value => value });
  const saved = [];
  const firstWrite = Promise.withResolvers();
  const firstWriteEntered = Promise.withResolvers();
  let attempts = 0;
  const coordinator = new HubRuntimeStateCoordinator({
    createSnapshot: () => preferences.snapshot(),
    store: { async save(snapshot) {
      if (++attempts === 1) {
        firstWriteEntered.resolve(snapshot);
        await firstWrite.promise;
      }
      saved.push(snapshot);
    } },
  });
  const dependencies = sharedSettingDependencies(options => coordinator.save(options),
    async () => ({ settings: { voiceInputLanguage: preferences.voiceInputLanguage } }));
  const service = new DesktopSettingsService({ ...dependencies, preferences });
  const setting = { name: "voiceInputLanguage" };
  const firstUse = { ...setting, value: "en-US", initialize: true };
  const pending = service.update(firstUse);
  assert.equal((await firstWriteEntered.promise).voiceInputLanguage, "en-US");
  const dictation = createVoiceDictationService({
    getLanguage: () => preferences.voiceInputLanguage,
    packageAvailable: () => true,
  });
  const otherClient = { source: "trusted-device", userId: "user", deviceId: "client-b" };
  const mic = { id: "1f72ce88-da21-4393-bc4b-a9d56cbc7f20" };
  assert.equal((await dictation.start(mic, otherClient)).admitted, false);
  assert.equal(preferences.voiceInputLanguage, null);
  const unrelated = coordinator.save();
  firstWrite.reject(new Error("SQLITE_BUSY"));
  await assert.rejects(pending, /SQLITE_BUSY/u);
  await unrelated;
  assert.equal(saved[0].voiceInputLanguage, null);
  assert.equal((await dictation.start(mic, otherClient)).admitted, false);

  const results = await Promise.all([service.update(firstUse), service.update(firstUse)]);
  assert.deepEqual(results.map(result => result.setting.changed), [true, false]);
  assert.equal(saved[1].voiceInputLanguage, "en-US");
  assert.equal(saved.length, 2);
  assert.equal((await dictation.start(mic, otherClient)).admitted, true);

  preferences = new AgentPreferencesStore({ normalizeCodexModel: value => value });
  preferences.restore(saved[1]);
  const restored = new DesktopSettingsService({ ...dependencies, preferences });
  assert.equal((await restored.update(firstUse)).setting.changed, false);
  const result = await restored.update({ ...setting, value: "ru-RU", streamId: "old-stream" });
  assert.equal(result.settings.voiceInputLanguage, "ru-RU");
  assert.equal((await restored.update(firstUse)).settings.voiceInputLanguage, "ru-RU");
  assert.deepEqual(saved.map(snapshot => snapshot.voiceInputLanguage), [null, "en-US", "ru-RU"]);
});

test("text preview wrap is an independent setting committed with the shared runtime preferences", async () => {
  const preferences = new AgentPreferencesStore({ normalizeCodexModel: value => value });
  preferences.restore({ voiceInputLanguage: "ru-RU" });
  assert.equal(preferences.textPreviewWordWrap, false);
  let persisted;
  let unavailable = false;
  const coordinator = new HubRuntimeStateCoordinator({
    createSnapshot: () => preferences.snapshot(),
    store: { async save(snapshot) {
      if (unavailable) throw new Error("SQLITE_BUSY");
      persisted = JSON.stringify(snapshot);
    } },
  });
  const service = new DesktopSettingsService({
    ...sharedSettingDependencies(options => coordinator.save(options), async () => ({ settings: preferences.snapshot() })),
    preferences,
  });
  const setting = { name: "textPreviewWordWrap", streamId: "previous-stream" };
  await service.update({ ...setting, value: true });
  assert.equal(preferences.textPreviewWordWrap, true);
  unavailable = true;
  await assert.rejects(() => service.update({ ...setting, value: false }), /SQLITE_BUSY/u);
  assert.equal(preferences.textPreviewWordWrap, true);

  const restored = new AgentPreferencesStore({ normalizeCodexModel: value => value });
  restored.restore(JSON.parse(persisted));
  assert.equal(restored.textPreviewWordWrap, true);
  assert.equal(restored.voiceInputLanguage, "ru-RU");
  unavailable = false;
  assert.equal((await service.update({ ...setting, value: false })).settings.textPreviewWordWrap, false);
  restored.restore(JSON.parse(persisted));
  assert.equal(restored.textPreviewWordWrap, false);
});

test("Desktop settings service rejects a stale task-scoped mutation", async () => {
  const noop = () => {};
  const service = new DesktopSettingsService({
    isSelected: () => false, selectedTask: () => ({}), switchProvider: async () => ({}), isCodex: () => true,
    threadId: () => "t1", isCompacting: () => false, switchCodexModel: () => ({}), switchClaudeModel: () => ({}),
    updateCodexThreadSettings: async () => {}, createCodexThread: async () => {}, saveState: async () => {}, getCodexReasoning: () => "high",
    setCodexReasoning: noop, getClaudeReasoning: () => "high", setClaudeReasoning: noop,
    getCodexMode: () => "default", setCodexMode: noop, getClaudeMode: () => "default", setClaudeMode: noop,
    getAutoApprove: () => true, setAutoApprove: noop, getIncludeClaudeUsage: () => true, setIncludeClaudeUsage: noop,
    getActivityRecentMinutes: () => 180, setActivityRecentMinutes: noop,
    getStreamOrderMode: () => "activity", setStreamOrderMode: noop,
    getStreamCardWidthMode: () => "auto", setStreamCardWidthMode: noop,
    getStreamCardFixedWidth: () => 90, setStreamCardFixedWidth: noop,
    getStreamCardGapEnabled: () => false, setStreamCardGapEnabled: noop,
    getPinnedWorkspaceStreams: () => ({}), setPinnedWorkspaceStreams: noop,
    getQuickMessages: () => ({ streams: {}, workspaces: {} }), setQuickMessages: noop,
    getQuickMessageActionMode: () => "insert", setQuickMessageActionMode: noop,
    projectUsage: async () => {}, findProjectIndex: () => 0, switchProject: async () => ({}), snapshot: async () => ({}),
    reasoningEfforts: ["high"], collaborationModes: ["default"],
  });
  await assert.rejects(service.update({ name: "model", value: "gpt" }), /уже не к выбранному/u);
});

test("Desktop settings service rejects a stale project mutation before switching", async () => {
  let switched = false;
  const noop = () => {};
  const service = new DesktopSettingsService({
    isSelected: () => false, selectedTask: () => ({ streamId: "other" }), switchProvider: async () => ({}), isCodex: () => true,
    threadId: () => "t1", isCompacting: () => false, switchCodexModel: () => ({}), switchClaudeModel: () => ({}),
    updateCodexThreadSettings: async () => {}, createCodexThread: async () => {}, saveState: async () => {}, getCodexReasoning: () => "high",
    setCodexReasoning: noop, getClaudeReasoning: () => "high", setClaudeReasoning: noop,
    getCodexMode: () => "default", setCodexMode: noop, getClaudeMode: () => "default", setClaudeMode: noop,
    getAutoApprove: () => true, setAutoApprove: noop, getIncludeClaudeUsage: () => true, setIncludeClaudeUsage: noop,
    getActivityRecentMinutes: () => 180, setActivityRecentMinutes: noop,
    getStreamOrderMode: () => "activity", setStreamOrderMode: noop,
    getStreamCardWidthMode: () => "auto", setStreamCardWidthMode: noop,
    getStreamCardFixedWidth: () => 90, setStreamCardFixedWidth: noop,
    getStreamCardGapEnabled: () => false, setStreamCardGapEnabled: noop,
    getPinnedWorkspaceStreams: () => ({}), setPinnedWorkspaceStreams: noop,
    getQuickMessages: () => ({ streams: {}, workspaces: {} }), setQuickMessages: noop,
    getQuickMessageActionMode: () => "insert", setQuickMessageActionMode: noop,
    projectUsage: async () => {}, findProjectIndex: () => 0, switchProject: async () => { switched = true; return {}; }, snapshot: async () => ({}),
    reasoningEfforts: ["high"], collaborationModes: ["default"],
  });
  await assert.rejects(service.update({
    name: "project",
    value: "D:/client",
    streamId: "stream-client",
    provider: "codex",
    threadId: "thread-client",
  }), /уже не к выбранному/u);
  assert.equal(switched, false);
});

test("Desktop settings service persists the shared recent activity period", async () => {
  let current = 180;
  let saveCount = 0;
  const noop = () => {};
  const service = new DesktopSettingsService({
    isSelected: () => true, selectedTask: () => ({}), switchProvider: async () => ({}), isCodex: () => true,
    threadId: () => "t1", isCompacting: () => false, switchCodexModel: () => ({}), switchClaudeModel: () => ({}),
    updateCodexThreadSettings: async () => {}, createCodexThread: async () => {}, saveState: async () => { saveCount += 1; }, getCodexReasoning: () => "high",
    setCodexReasoning: noop, getClaudeReasoning: () => "high", setClaudeReasoning: noop,
    getCodexMode: () => "default", setCodexMode: noop, getClaudeMode: () => "default", setClaudeMode: noop,
    getAutoApprove: () => true, setAutoApprove: noop, getIncludeClaudeUsage: () => true, setIncludeClaudeUsage: noop,
    getActivityRecentMinutes: () => current, setActivityRecentMinutes: (value) => { current = value; },
    getStreamOrderMode: () => "activity", setStreamOrderMode: noop,
    getStreamCardWidthMode: () => "auto", setStreamCardWidthMode: noop,
    getStreamCardFixedWidth: () => 90, setStreamCardFixedWidth: noop,
    getStreamCardGapEnabled: () => false, setStreamCardGapEnabled: noop,
    getPinnedWorkspaceStreams: () => ({}), setPinnedWorkspaceStreams: noop,
    getQuickMessages: () => ({ streams: {}, workspaces: {} }), setQuickMessages: noop,
    getQuickMessageActionMode: () => "insert", setQuickMessageActionMode: noop,
    projectUsage: async () => {}, findProjectIndex: () => 0, switchProject: async () => ({}),
    snapshot: async () => ({ settings: { activityRecentMinutes: current } }),
    reasoningEfforts: ["high"], collaborationModes: ["default"],
  });

  const result = await service.update({ name: "activityRecentMinutes", value: "245" });

  assert.equal(current, 245);
  assert.equal(saveCount, 1);
  assert.equal(result.setting.changed, true);
  await assert.rejects(
    service.update({ name: "activityRecentMinutes", value: "50000" }),
    /Неизвестный период/u,
  );
});

test("Desktop settings service commits Claude usage only after projection", async () => {
  let current = false;
  let releaseProjection;
  let saveCount = 0;
  const projected = new Promise((resolve) => { releaseProjection = resolve; });
  const noop = () => {};
  const service = new DesktopSettingsService({
    isSelected: () => true, selectedTask: () => ({}), switchProvider: async () => ({}), isCodex: () => true,
    threadId: () => "t1", isCompacting: () => false, switchCodexModel: () => ({}), switchClaudeModel: () => ({}),
    updateCodexThreadSettings: async () => {}, createCodexThread: async () => {}, saveState: async () => { saveCount += 1; }, getCodexReasoning: () => "high",
    setCodexReasoning: noop, getClaudeReasoning: () => "high", setClaudeReasoning: noop,
    getCodexMode: () => "default", setCodexMode: noop, getClaudeMode: () => "default", setClaudeMode: noop,
    getAutoApprove: () => true, setAutoApprove: noop,
    getIncludeClaudeUsage: () => current,
    setIncludeClaudeUsage: (value) => { current = value; },
    getActivityRecentMinutes: () => 180, setActivityRecentMinutes: noop,
    getStreamOrderMode: () => "activity", setStreamOrderMode: noop,
    getStreamCardWidthMode: () => "auto", setStreamCardWidthMode: noop,
    getStreamCardFixedWidth: () => 90, setStreamCardFixedWidth: noop,
    getStreamCardGapEnabled: () => false, setStreamCardGapEnabled: noop,
    getPinnedWorkspaceStreams: () => ({}), setPinnedWorkspaceStreams: noop,
    getQuickMessages: () => ({ streams: {}, workspaces: {} }), setQuickMessages: noop,
    getQuickMessageActionMode: () => "insert", setQuickMessageActionMode: noop,
    projectUsage: async (value) => {
      assert.equal(value, true);
      await projected;
    },
    findProjectIndex: () => 0, switchProject: async () => ({}),
    snapshot: async () => ({ settings: { includeClaudeUsage: current } }),
    reasoningEfforts: ["high"], collaborationModes: ["default"],
  });

  const updating = service.update({ name: "includeClaudeUsage", value: "true" });
  await Promise.resolve();
  assert.equal(current, false);
  assert.equal(saveCount, 0);

  releaseProjection();
  const result = await updating;

  assert.equal(current, true);
  assert.equal(saveCount, 1);
  assert.equal(result.settings.includeClaudeUsage, true);
});

test("Desktop settings service persists shared Stream card settings", async () => {
  const current = {
    streamOrderMode: "activity",
    streamCardWidthMode: "auto",
    streamCardFixedWidth: 90,
    streamCardGapEnabled: false,
    pinnedWorkspaceStreams: {},
    quickMessages: { global: [], streams: {}, workspaces: {} },
    quickMessageActionMode: "insert",
  };
  let saveCount = 0;
  const noop = () => {};
  const service = new DesktopSettingsService({
    isSelected: () => true, selectedTask: () => ({}), switchProvider: async () => ({}), isCodex: () => true,
    threadId: () => "t1", isCompacting: () => false, switchCodexModel: () => ({}), switchClaudeModel: () => ({}),
    updateCodexThreadSettings: async () => {}, createCodexThread: async () => {}, saveState: async () => { saveCount += 1; }, getCodexReasoning: () => "high",
    setCodexReasoning: noop, getClaudeReasoning: () => "high", setClaudeReasoning: noop,
    getCodexMode: () => "default", setCodexMode: noop, getClaudeMode: () => "default", setClaudeMode: noop,
    getAutoApprove: () => true, setAutoApprove: noop, getIncludeClaudeUsage: () => true, setIncludeClaudeUsage: noop,
    getActivityRecentMinutes: () => 180, setActivityRecentMinutes: noop,
    getStreamOrderMode: () => current.streamOrderMode,
    setStreamOrderMode: (value) => { current.streamOrderMode = value; },
    getStreamCardWidthMode: () => current.streamCardWidthMode,
    setStreamCardWidthMode: (value) => { current.streamCardWidthMode = value; },
    getStreamCardFixedWidth: () => current.streamCardFixedWidth,
    setStreamCardFixedWidth: (value) => { current.streamCardFixedWidth = value; },
    getStreamCardGapEnabled: () => current.streamCardGapEnabled,
    setStreamCardGapEnabled: (value) => { current.streamCardGapEnabled = value; },
    getPinnedWorkspaceStreams: () => current.pinnedWorkspaceStreams,
    setPinnedWorkspaceStreams: (value) => { current.pinnedWorkspaceStreams = value; },
    getQuickMessages: () => current.quickMessages,
    setQuickMessages: (value) => { current.quickMessages = value; },
    getQuickMessageActionMode: () => current.quickMessageActionMode,
    setQuickMessageActionMode: (value) => { current.quickMessageActionMode = value; },
    projectUsage: async () => {}, findProjectIndex: () => 0, switchProject: async () => ({}),
    snapshot: async () => ({ settings: { ...current } }),
    reasoningEfforts: ["high"], collaborationModes: ["default"],
  });

  await service.update({ name: "streamOrderMode", value: "manual" });
  await service.update({ name: "streamCardWidthMode", value: "fixed" });
  await service.update({ name: "streamCardFixedWidth", value: "237" });
  const result = await service.update({ name: "streamCardGapEnabled", value: "true" });
  await service.update({
    name: "pinnedWorkspaceStreams",
    value: JSON.stringify({ "workspace-1": ["stream-1"] }),
  });
  await service.update({ name: "quickMessageActionMode", value: "send" });
  await service.update({
    name: "quickMessages",
    value: JSON.stringify({
      global: ["пинг"],
      streams: { "stream-1": ["релизь"] },
      workspaces: { "workspace-1": ["проверь"] },
    }),
  });

  assert.deepEqual(current, {
    streamOrderMode: "manual",
    streamCardWidthMode: "fixed",
    streamCardFixedWidth: 237,
    streamCardGapEnabled: true,
    pinnedWorkspaceStreams: { "workspace-1": ["stream-1"] },
    quickMessages: {
      global: ["пинг"],
      streams: { "stream-1": ["релизь"] },
      workspaces: { "workspace-1": ["проверь"] },
    },
    quickMessageActionMode: "send",
  });
  assert.equal(saveCount, 7);
  assert.equal(result.settings.streamCardGapEnabled, true);
  await assert.rejects(
    service.update({ name: "streamCardFixedWidth", value: "451" }),
    /Неизвестная ширина/u,
  );
  await assert.rejects(
    service.update({ name: "quickMessageActionMode", value: "unknown" }),
    /Неизвестный режим prompt-шаблонов/u,
  );
});

test("Desktop settings service creates a new Codex Thread when a model crosses backend ownership", async () => {
  let currentModel = "fake-codex";
  let created = 0;
  const noop = () => {};
  const service = new DesktopSettingsService({
    isSelected: () => true, selectedTask: () => ({}), switchProvider: async () => ({}), isCodex: () => true,
    threadId: () => "fake-thread", isCompacting: () => false,
    switchCodexModel: (value) => { currentModel = value; return { changed: true }; }, switchClaudeModel: () => ({}),
    updateCodexThreadSettings: async () => {
      const error = new Error("model belongs to another Thread backend");
      error.data = { kind: "threadBackendChangeRequiresNewThread" };
      throw error;
    },
    createCodexThread: async () => { created += 1; }, saveState: async () => {}, getCodexReasoning: () => "high",
    setCodexReasoning: noop, getClaudeReasoning: () => "high", setClaudeReasoning: noop,
    getCodexMode: () => "default", setCodexMode: noop, getClaudeMode: () => "default", setClaudeMode: noop,
    getAutoApprove: () => true, setAutoApprove: noop, getIncludeClaudeUsage: () => true, setIncludeClaudeUsage: noop,
    getActivityRecentMinutes: () => 180, setActivityRecentMinutes: noop,
    getStreamOrderMode: () => "activity", setStreamOrderMode: noop,
    getStreamCardWidthMode: () => "auto", setStreamCardWidthMode: noop,
    getStreamCardFixedWidth: () => 90, setStreamCardFixedWidth: noop,
    getStreamCardGapEnabled: () => false, setStreamCardGapEnabled: noop,
    getPinnedWorkspaceStreams: () => ({}), setPinnedWorkspaceStreams: noop,
    getQuickMessages: () => ({ streams: {}, workspaces: {} }), setQuickMessages: noop,
    getQuickMessageActionMode: () => "insert", setQuickMessageActionMode: noop,
    projectUsage: async () => {}, findProjectIndex: () => 0, switchProject: async () => ({}),
    snapshot: async () => ({ settings: { model: currentModel } }),
    reasoningEfforts: ["high"], collaborationModes: ["default"],
  });

  const result = await service.update({ name: "model", value: "gpt-5.6-terra" });

  assert.equal(created, 1);
  assert.equal(result.settings.model, "gpt-5.6-terra");
});

test("Desktop settings service saves the changed model in the selected stream", async () => {
  const noop = () => {};
  let remembered = 0;
  const service = new DesktopSettingsService({
    isSelected: () => true, selectedTask: () => ({ streamId: "s1" }), switchProvider: async () => ({}),
    isCodex: () => false,
    threadId: () => "t1", isCompacting: () => false,
    switchCodexModel: () => ({ changed: true }), switchClaudeModel: () => ({ changed: true }),
    updateCodexThreadSettings: async () => {}, createCodexThread: async () => {}, saveState: async () => {},
    getCodexReasoning: () => "high",
    setCodexReasoning: noop, getClaudeReasoning: () => "high", setClaudeReasoning: noop,
    getCodexMode: () => "default", setCodexMode: noop, getClaudeMode: () => "default", setClaudeMode: noop,
    getAutoApprove: () => true, setAutoApprove: noop, getIncludeClaudeUsage: () => true, setIncludeClaudeUsage: noop,
    getActivityRecentMinutes: () => 180, setActivityRecentMinutes: noop,
    getStreamOrderMode: () => "activity", setStreamOrderMode: noop,
    getStreamCardWidthMode: () => "auto", setStreamCardWidthMode: noop,
    getStreamCardFixedWidth: () => 90, setStreamCardFixedWidth: noop,
    getStreamCardGapEnabled: () => false, setStreamCardGapEnabled: noop,
    getPinnedWorkspaceStreams: () => ({}), setPinnedWorkspaceStreams: noop,
    getQuickMessages: () => ({ streams: {}, workspaces: {} }), setQuickMessages: noop,
    getQuickMessageActionMode: () => "insert", setQuickMessageActionMode: noop,
    projectUsage: async () => {}, findProjectIndex: () => 0, switchProject: async () => ({}),
    snapshot: async () => ({}), reasoningEfforts: ["high"], collaborationModes: ["default"],

    rememberStreamAgentSettings: async () => { remembered += 1; },
  });
  await service.update({
    name: "model", value: "claude-opus-5", provider: "claude", threadId: "t1", streamId: "s1",
  });
  assert.equal(remembered, 1);
});

test("Desktop settings service does not touch stream settings for shared preferences", async () => {
  const noop = () => {};
  let remembered = 0;
  const service = new DesktopSettingsService({
    isSelected: () => true, selectedTask: () => ({ streamId: "s1" }), switchProvider: async () => ({}),
    isCodex: () => false,
    threadId: () => "t1", isCompacting: () => false,
    switchCodexModel: () => ({ changed: true }), switchClaudeModel: () => ({ changed: true }),
    updateCodexThreadSettings: async () => {}, createCodexThread: async () => {}, saveState: async () => {},
    getCodexReasoning: () => "high",
    setCodexReasoning: noop, getClaudeReasoning: () => "high", setClaudeReasoning: noop,
    getCodexMode: () => "default", setCodexMode: noop, getClaudeMode: () => "default", setClaudeMode: noop,
    getAutoApprove: () => true, setAutoApprove: noop, getIncludeClaudeUsage: () => true, setIncludeClaudeUsage: noop,
    getActivityRecentMinutes: () => 180, setActivityRecentMinutes: noop,
    getStreamOrderMode: () => "activity", setStreamOrderMode: noop,
    getStreamCardWidthMode: () => "auto", setStreamCardWidthMode: noop,
    getStreamCardFixedWidth: () => 90, setStreamCardFixedWidth: noop,
    getStreamCardGapEnabled: () => false, setStreamCardGapEnabled: noop,
    getPinnedWorkspaceStreams: () => ({}), setPinnedWorkspaceStreams: noop,
    getQuickMessages: () => ({ streams: {}, workspaces: {} }), setQuickMessages: noop,
    getQuickMessageActionMode: () => "insert", setQuickMessageActionMode: noop,
    projectUsage: async () => {}, findProjectIndex: () => 0, switchProject: async () => ({}),
    snapshot: async () => ({}), reasoningEfforts: ["high"], collaborationModes: ["default"],

    rememberStreamAgentSettings: async () => { remembered += 1; },
  });
  await service.update({ name: "streamOrderMode", value: "manual" });
  assert.equal(remembered, 0);
});
