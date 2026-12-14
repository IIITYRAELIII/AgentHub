import { ApplicationCommandBus } from "./application-command-bus.mjs";

export function commandClientContext(context, fallbackClientId) {
  const source = String(context?.source ?? "").trim();
  const userId = String(context?.userId ?? "").trim();
  return {
    ...context,
    clientId: String(context?.clientId ?? "").trim()
      || [source || fallbackClientId, userId].filter(Boolean).join(":"),
  };
}

export function commandTaskTarget(params) {
  return {
    streamId: String(params?.streamId ?? "").trim() || null,
    provider: String(params?.provider ?? "").trim() || null,
    projectRoot: String(params?.projectRoot ?? "").trim() || null,
    threadId: String(params?.threadId ?? "").trim() || null,
  };
}

export function createApplicationCommandService({ handlers, commandTrace = null }) {
  if (!handlers || typeof handlers !== "object") throw new TypeError("command handlers are required");
  const required = [
    "selectTask", "createTask", "rotateStream", "renameTask", "archiveTask",
    "updateSetting", "cancelRun", "resolveApproval",
    "renameWorkspace", "updateWorkspaceSettings", "moveWorkspaceToFolder", "renameWorkspaceFolder", "updateWorkspaceDeveloperRules", "createWorkspace", "archiveWorkspace", "restoreWorkspace", "deleteArchivedWorkspace", "createWorkspaceFromStream", "mergeWorkspaces", "createStream",
    "renameStream", "archiveStream", "updateStreamSettings", "updateStreamDeveloperRules", "moveStream",
  ];
  for (const name of required) {
    if (typeof handlers[name] !== "function") throw new TypeError(`${name} handler is required`);
  }

  const settingTarget = (params) => {
    const name = String(params?.name ?? "").trim();
    if (!["provider", "project", "model", "reasoning", "mode"].includes(name)) return null;
    const target = commandTaskTarget(params);
    if (!target.provider || !target.threadId) {
      throw new Error(`${name} setting requires an exact task identity`);
    }
    return target;
  };

  const startQueueWait = ({ payload, type }) => {
    const span = commandTrace?.startBestEffortSpan?.({
      commandId: payload.clientTraceId, stage: "catalog-command-queue", transport: "runtime",
      metadata: { action: type.replace(".", "-") },
    });
    return () => span?.finish({ outcome: "succeeded" });
  };
  const bus = new ApplicationCommandBus()
    .register("task.select", {
      mutating: true,
      target: "required",
      lane: "global",
      handler: ({ payload, target, context }) => handlers.selectTask({ ...payload, ...target }, context),
    })
    .register("task.create", {
      mutating: true,
      target: "none",
      lane: "global",
      handler: ({ payload, context }) => handlers.createTask(payload, context),
    })
    .register("stream.rotate", {
      mutating: true,
      target: "required",
      lane: "target",
      handler: ({ payload, target }) => handlers.rotateStream({ ...payload, ...target }),
    })
    .register("task.rename", {
      mutating: true,
      target: "required",
      lane: "global",
      handler: ({ payload, target }) => handlers.renameTask({ ...payload, ...target }),
    })
    .register("task.archive", {
      mutating: true,
      target: "required",
      lane: "global",
      handler: ({ payload, target }) => handlers.archiveTask({ ...payload, ...target }),
    })
    .register("settings.update", {
      mutating: true,
      target: "optional",
      lane: "global",
      handler: ({ payload, target }) => handlers.updateSetting({ ...payload, ...target }),
    })
    .register("run.cancel", {
      mutating: true,
      target: "required",
      lane: "target",
      handler: ({ payload, target }) => handlers.cancelRun({ ...payload, ...target }),
    })
    .register("approval.resolve", {
      mutating: true,
      target: "optional",
      lane: "global",
      handler: ({ payload }) => handlers.resolveApproval(payload),
    })
    .register("workspace.rename", {
      mutating: true, target: "none", lane: "global", startQueueWait,
      handler: ({ payload }) => handlers.renameWorkspace(payload),
    })
    .register("workspace.settings.update", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.updateWorkspaceSettings(payload),
    })
    .register("workspace.folder.move", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.moveWorkspaceToFolder(payload),
    })
    .register("workspace.folder.catalog", {
      target: "none", handler: () => handlers.workspaceFolderCatalog(),
    })
    .register("workspace.folder.preview", {
      target: "none", handler: ({ payload }) => handlers.previewWorkspaceFolderDeletion(payload),
    })
    .register("workspace.folder.result", {
      target: "none", handler: ({ payload }) => handlers.workspaceFolderCommandResult(payload),
    })
    .register("workspace.folder.command", {
      mutating: true, target: "none", lane: "global",
      startQueueWait: (envelope) => envelope.payload.action === "reorder" ? startQueueWait(envelope) : null,
      handler: ({ payload }) => handlers.workspaceFolderCommand(payload),
    })
    .register("workspace.folder.rename", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.renameWorkspaceFolder(payload),
    })
    .register("workspace.developer-rules.update", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.updateWorkspaceDeveloperRules(payload),
    })
    .register("workspace.create", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.createWorkspace(payload),
    })
    .register("workspace.archive", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.archiveWorkspace(payload),
    })
    .register("workspace.restore", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.restoreWorkspace(payload),
    })
    .register("workspace.delete-archived", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.deleteArchivedWorkspace(payload),
    })
    .register("workspace.create-from-stream", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.createWorkspaceFromStream(payload),
    })
    .register("workspace.merge", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.mergeWorkspaces(payload),
    })
    .register("stream.rename", {
      mutating: true, target: "none", lane: "global", startQueueWait,
      handler: ({ payload }) => handlers.renameStream(payload),
    })
    .register("stream.archive", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.archiveStream(payload),
    })
    .register("stream.create", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.createStream(payload),
    })
    .register("stream.settings.update", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.updateStreamSettings(payload),
    })
    .register("stream.developer-rules.update", {
      mutating: true, target: "none", lane: "global",
      handler: ({ payload }) => handlers.updateStreamDeveloperRules(payload),
    })
    .register("stream.move", {
      mutating: true, target: "none", lane: "global", startQueueWait,
      handler: ({ payload }) => handlers.moveStream(payload),
    });

  const dispatch = (type, params, context, { target = null } = {}) => bus.dispatch({
    type,
    payload: params,
    target,
    context: commandClientContext(context, "agent-hub"),
  });

  return Object.freeze({
    dispatch,
    settingTarget,
    selectTaskFromBinding(binding, context = {}) {
      return dispatch(
        "task.select",
        { taskTitle: binding?.taskTitle },
        context,
        { target: commandTaskTarget(binding) },
      );
    },
  });
}
