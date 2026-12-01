import { taskHasUnreadAnswer } from "../infrastructure/persistence/task-read-state-store.mjs";
import { DesktopReadModelService } from "../interfaces/desktop/desktop-read-model-service.mjs";
import { createDesktopSnapshotFactory } from "../interfaces/desktop/desktop-snapshot.mjs";
import { createDesktopTaskHistoryFactory } from "../interfaces/desktop/desktop-task-history.mjs";

export function createDesktopReadComposition({
  snapshot,
  readModel,
  history,
}) {
  const {
    desktopContextSnapshot,
    desktopRunSnapshot,
    desktopTaskSnapshot,
    desktopReadTask,
    desktopSnapshot: rawDesktopSnapshot,
  } = createDesktopSnapshotFactory({
    ...snapshot,
    readState: {
      hasTerminalTurn: (identity) => readModel.readStateStore.hasTerminalTurn?.(identity),
      hasUnread: (answer) => taskHasUnreadAnswer(answer, readModel.readStateStore.get(answer)),
    },
  });

  const desktopReadModel = new DesktopReadModelService({
    snapshot: rawDesktopSnapshot,
    resolveReadTask: desktopReadTask,
    readStateStore: readModel.readStateStore,
    trustedDeviceUserId: readModel.trustedDeviceUserId,
    hasAllowedUsers: readModel.hasAllowedUsers,
    androidEnabled: readModel.androidEnabled,
    lastTaskMessage: readModel.lastTaskMessage,
    hasUnread: taskHasUnreadAnswer,
    commandTrace: readModel.commandTrace,
  });

  const desktopSnapshot = (...args) => desktopReadModel.snapshot(...args);
  const desktopTaskHistory = createDesktopTaskHistoryFactory(history);

  return {
    desktopContextSnapshot,
    desktopRunSnapshot,
    desktopTaskSnapshot,
    desktopSnapshot,
    desktopTaskHistory,
    markDesktopTaskRead: (...args) => desktopReadModel.markTaskRead(...args),
  };
}
