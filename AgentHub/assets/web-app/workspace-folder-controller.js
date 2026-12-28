"use strict";
(() => {
  const translate = (key, fallback, parameters) => window.AgentHubInterfaceLanguage?.text(key, parameters) ?? fallback;
  const defaultMinimum = 3;
  const folderMinimum = folder => folder?.minimumVisibleWorkspaces ?? defaultMinimum;
  function readFolderMinimum(input) {
    if (input.validity?.badInput) return null;
    const { value } = input;
    if (value === "") return defaultMinimum;
    const decimal = /^[+-]?(\d*)(?:\.(\d+))?(?:e([+-]?\d+))?$/iu.exec(value);
    if (!decimal) return null;
    const [, whole, fraction = "", exponent = "0"] = decimal;
    const digits = whole + fraction;
    if (!digits) return null;
    const tail = /[1-9]0*$/u.exec(digits);
    if (!tail) return 0;
    // The decimal shift must leave only trailing zeros after the decimal point.
    const trailingZeros = tail[0].length - 1;
    if (Number(exponent) < fraction.length - trailingZeros) return null;
    const count = Number(value);
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  }
  const pendingTitle = action => {
    if (action === "remove") return translate("workspace.folder.removeResult", "Результат удаления пока не подтверждён");
    if (action === "move") return translate("workspace.folder.moveResult", "Результат перемещения пока не подтверждён");
    if (action === "update") return translate("workspace.folder.saveResult", "Результат сохранения пока не подтверждён");
    return translate("workspace.folder.resultNotice", "Результат операции пока не подтверждён");
  };
  const MIME = "application/x-agent-hub-workspace";
  const FOLDER_ORDER_MIME = "application/x-agent-hub-folder-order";
  const plural = n => n % 10 === 1 && n % 100 !== 11 ? "воркспейс" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? "воркспейса" : "воркспейсов";
  const singular = n => n % 10 === 1 && n % 100 !== 11;
  const movement = n => `${n} ${plural(n)} ${singular(n) ? "будет перемещён" : "будут перемещены"} в «Без папки».`;
  function deletedFolderText(folder, count) {
    const title = translate("workspace.folder.deleted", `Папка «${folder}» удалена.`, { folder });
    if (!count) return title;
    const fallback = `${count} ${plural(count)} ${singular(count) ? "перемещён" : "перемещены"} в «Без папки».`;
    return title + " " + translate("workspace.folder.deletedMembers", fallback, { count });
  }

  function create({ rail, getWorkspaces, isMobile, toast, focusResult, storageKey, onOrderChanged }) {
    let model = null, transport = null, modal = null, drag = null;
    let orderDrag = null, orderTarget = null, pendingOrder = null;
    let foldersById = new Map(), foldersByName = new Map();
    const operations = new Map(), inFlight = new Set(), heldClosed = new Set();
    const readPreference = key => {
      try {
        const values = JSON.parse(localStorage.getItem(`${storageKey}:${key}`) || "[]");
        return Array.isArray(values) ? values : [];
      } catch { return []; }
    };
    const savePreference = (key, values) => {
      try { localStorage.setItem(`${storageKey}:${key}`, JSON.stringify(values)); }
      catch { /* Presentation remains available for the current page. */ }
    };
    let folderPlacements = [];
    const expandedMembers = new Set(readPreference("expanded-members").filter(id => typeof id === "string" && id));
    let lastAnnouncement = "";
    const node = (tag, text, attrs = {}) => {
      const item = document.createElement(tag);
      if (text) item.textContent = text;
      for (const [key,value] of Object.entries(attrs)) item.setAttribute(key,value);
      return item;
    };
    const live = node("div", "", { class: "folder-catalog-live", "aria-live": "polite", "aria-atomic": "true" });
    const notices = node("div", "", { class: "folder-catalog-notices", "data-folder-notices": "" });
    const orderMarker = node("span", "", { class: "task-drop-indicator", "aria-hidden": "true", popover: "manual" });
    rail.before(live, notices);
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || "[]");
      for (const item of saved) if (item?.input?.requestId && item.input.payload) operations.set(item.input.requestId,{ ...item, state: "unknown" });
      for (const id of JSON.parse(localStorage.getItem(`${storageKey}:closed-targets`) || "[]")) heldClosed.add(id);
    } catch { /* A corrupt recovery record never authorizes a submission. */ }
    function persist() { localStorage.setItem(storageKey,JSON.stringify([...operations.values()],(key,value) => key === "origin" ? undefined : value)); }
    function persistAfterAdmission() { try { persist(); } catch { /* Original pending input was saved before dispatch; keep it for readback. */ } }
    function persistClosed() { try { localStorage.setItem(`${storageKey}:closed-targets`,JSON.stringify([...heldClosed])); } catch { /* Presentation only. */ } }
    function announce(text) {
      if (text === lastAnnouncement) return;
      lastAnnouncement = text; live.textContent = text;
    }
    const byId = id => foldersById.get(id);
    const byName = name => foldersByName.get(name);
    const trace = window.AgentHubCommandTrace;
    const samePlacements = (left, right) => left.length === right.length
      && left.every(({ name, slot }, index) => right[index].name === name && right[index].slot === slot);
    function projectPlacements() {
      const order = pendingOrder?.input.payload.placements ?? (Array.isArray(model?.placements) ? model.placements : []);
      folderPlacements = order.flatMap(({ id, slot }) => {
        const folder = byId(id);
        return folder ? [{ name: folder.name, slot }] : [];
      });
    }
    function showPendingOrder(record) {
      const previous = folderPlacements;
      pendingOrder = record;
      projectPlacements();
      if (!samePlacements(previous, folderPlacements)) onOrderChanged();
    }
    const hasPendingAction = action => [...operations.values()].some(record => record.input.action === action);
    const workspace = id => getWorkspaces().find(item => item.id === id);
    function blocked({ folderId, workspaceId } = {}) {
      return [...operations.values()].some(item => item.state !== "draft" && (item.meta.workspaceId && item.meta.workspaceId === workspaceId
        || item.meta.folderId && item.meta.folderId === folderId));
    }
    function clearDrag() {
      drag = null;
      rail.querySelectorAll("[data-folder-drag-source], [data-folder-drop-target]").forEach(item => {
        item.removeAttribute("data-folder-drag-source"); item.removeAttribute("data-folder-drop-target");
      });
    }
    function decorate() {
      const setAttribute = (element, name, value) => {
        if (value == null) {
          if (element.hasAttribute(name)) element.removeAttribute(name);
        } else if (element.getAttribute(name) !== value) element.setAttribute(name, value);
      };
      const workspaceRows = rail.querySelectorAll(".task-workspace-item[data-workspace-select]");
      const movable = model && !isMobile()
        ? new Set(getWorkspaces().filter(item => item.kind === "user").map(item => item.id)) : null;
      for (const item of workspaceRows) {
        const operation = [...operations.values()].find(record => record.meta.workspaceId === item.dataset.workspaceSelect);
        const unresolved = operation && operation.state !== "pending";
        const busy = blocked({ workspaceId: item.dataset.workspaceSelect });
        const allowed = movable?.has(item.dataset.workspaceSelect) && !busy;
        setAttribute(item, "draggable", String(Boolean(model && allowed)));
        item.toggleAttribute("data-folder-move-busy",busy);
        item.toggleAttribute("data-folder-move-unknown",Boolean(unresolved));
        setAttribute(item, "aria-busy", String(Boolean(operation && ["pending", "checking"].includes(operation.state))));
        setAttribute(item, "aria-description", unresolved
          ? translate("workspace.folder.moveUnconfirmed", "Результат предыдущего перемещения пока не подтверждён.") : null);
      }
      for (const item of rail.querySelectorAll('[data-workspace-folder-kind="folder"]')) {
        const folder = byName(item.dataset.workspaceFolderName);
        const busy = folder && blocked({ folderId: folder.id });
        item.toggleAttribute("data-folder-move-busy",Boolean(busy));
        const pending = folder && [...operations.values()].some(record => record.state === "pending" && record.meta.targetId === folder.id);
        item.toggleAttribute("data-folder-operation-pending",Boolean(pending));
        setAttribute(item, "aria-busy", String(Boolean(pending || busy)));
        for (const control of item.querySelectorAll(":scope > [data-folder-menu], :scope > div > [data-mobile-folder-rename]")) {
          control.toggleAttribute("disabled", Boolean(busy || !model));
          setAttribute(control, "aria-description", busy
            ? translate("workspace.folder.previousUnconfirmed", "Результат предыдущей операции пока не подтверждён.") : null);
        }
      }
    }
    function updateNotices() {
      const focusedId = document.activeElement?.closest("[data-folder-notice-id]")?.dataset.folderNoticeId;
      notices.replaceChildren();
      for (const record of operations.values()) {
        if (record.state === "draft") {
          const folderName = byId(record.meta.folderId)?.name || record.meta.draft?.name || record.meta.folderName;
          const index = [...operations.values()].filter(item => item.state === "draft").indexOf(record) + 1;
          const region = node("section","",{ role: "region", "aria-label": translate("workspace.folder.draftRegion", `Изменения папки не сохранены: «${folderName}», черновик ${index}`, { folder: folderName, index }), "data-folder-notice-id": record.input.requestId });
          const open = node("button",translate("workspace.folder.draftOpen", "Открыть черновик"),{ type: "button", class: "board-task-primary" });
          open.onclick = () => {
            if (modal) return;
            record.restoreDraftRequested = true; void rejectedEditor(record,record.terminalReceipt);
          };
          region.append(node("strong",translate("workspace.folder.draftTitle", "Изменения папки не сохранены")),node("p",translate("workspace.folder.draftFolder", `Папка «${folderName}»`, { folder: folderName })),node("p",translate("workspace.folder.draftReview", "Черновик сохранён. Откройте его для проверки.")),open);
          notices.append(region); continue;
        }
        const unknown = record.state === "unknown" || record.state === "checking";
        if (!unknown) continue;
        const title = unknown ? pendingTitle(record.input.action === "update" ? null : record.input.action) : record.input.action === "remove" ? translate("workspace.folder.deleting", "Удаляем папку…") : translate("workspace.folder.saving", "Сохраняем каталог…");
        const region = node("section", "", { role: "region", "aria-label": title, "data-folder-notice-id": record.input.requestId });
        region.append(node("strong",title));
        if (unknown) {
          region.append(node("p",record.input.action === "move"
            ? translate(
              record.meta.targetName ? "workspace.folder.maybeInFolder" : "workspace.folder.maybeUnfiled",
              `Workspace „${record.meta.workspaceName}“ может уже находиться ${record.meta.targetName ? `в папке „${record.meta.targetName}“` : "в разделе „Без папки“"}. Показано текущее состояние каталога.`,
              { workspace: record.meta.workspaceName, folder: record.meta.targetName },
            )
            : record.input.action === "remove" ? translate("workspace.folder.maybeDeleted", "Папка могла быть удалена. Повторная команда не отправлена.")
            : translate("workspace.folder.maybeChanged", "Папка могла быть изменена. Повторная команда не отправлена.")));
          if (record.readError) region.append(node("p",record.readError,{ role: "alert", "aria-atomic": "true", class: "folder-catalog-alert" }));
          const button = node("button",record.state === "checking" ? translate("workspace.folder.checkPending", "Проверяем…") : translate("localWindow.reconcile", "Проверить результат"),{ type: "button", class: "board-task-primary" });
          button.setAttribute("aria-disabled",String(record.state === "checking"));
          button.addEventListener("click",() => void check(record)); region.append(button);
        }
        notices.append(region);
      }
      if (focusedId && !modal?.dialog.open) notices.querySelector(`[data-folder-notice-id="${CSS.escape(focusedId)}"] button`)?.focus({ preventScroll: true });
      decorate();
    }
    function errorNotice(text) {
      const alert = node("p",text,{ role: "alert", class: "folder-catalog-alert" });
      const close = node("button",translate("common.close", "Закрыть"),{ type: "button", class: "board-task-quiet" });
      close.addEventListener("click",() => alert.remove()); alert.append(close); notices.append(alert);
    }
    async function read(action, params) {
      if (!transport) throw new Error(translate("workspace.folder.catalogUnavailable", "Каталог пока недоступен."));
      return transport.control(action,params);
    }
    function focusAfter(detail) {
      if (detail.record?.input.action !== "update") { focusResult(detail); return; }
      const origin = detail.origin || detail.record.meta.origin;
      const visible = item => item?.isConnected && item.checkVisibility();
      const row = [...rail.querySelectorAll("[data-workspace-folder-id]")]
        .find(item => item.dataset.workspaceFolderId === detail.record.meta.folderId);
      const target = visible(origin) ? origin : row?.querySelector("[data-mobile-folder-rename]") || row?.querySelector("summary")
        || notices.querySelector("button") || rail.querySelector("button,summary,[tabindex]");
      if (visible(target)) target.focus({ preventScroll: true });
    }
    function closeModal({ terminal = false } = {}) {
      if (!modal || modal.busy) return;
      const current = modal; modal = null;
      if (!terminal && current.retainedRecord && current.mode === "edit") {
        operations.delete(current.retainedRecord.input.requestId); persistAfterAdmission(); updateNotices();
      }
      current.dialog.close(); current.dialog.remove();
      if (!terminal) focusAfter({ kind: "cancel", origin: current.origin, record: current.record
        || (current.base ? { input: { action: "update" }, meta: { folderId: current.base.id, origin: current.origin } } : null) });
    }
    function errorInModal(text) {
      if (!modal) return errorNotice(text);
      modal.error.hidden = false; modal.error.textContent = text;
    }
    function unknownModal(record) {
      if (!modal || modal.record !== record) return;
      modal.busy = false; modal.mode = "unknown";
      modal.dialog.setAttribute("aria-busy","false");
      modal.title.textContent = pendingTitle(record.input.action);
      modal.summary.textContent = record.input.action === "remove" ? translate("workspace.folder.maybeDeleted", "Папка могла быть удалена. Повторная команда не отправлена.") : record.input.action === "update" ? translate("workspace.folder.maybeChanged", "Папка могла быть изменена. Повторная команда не отправлена.") : translate("workspace.folder.maybeMoved", "Workspace мог быть перемещён. Повторная команда не отправлена.");
      modal.helper.textContent = record.input.action === "remove"
        ? translate("workspace.folder.checkRemove", "Проверка результата безопасна и не повторяет удаление.")
        : record.input.action === "update"
          ? translate("workspace.folder.checkSave", "Проверка результата безопасна и не повторяет сохранение.")
          : translate("workspace.folder.checkMove", "Проверка результата безопасна и не повторяет перемещение.");
      if (modal.editor) {
        for (const label of modal.labels) label.hidden = true;
        modal.rules.fields.hidden = true;
        modal.summary.hidden = modal.helper.hidden = false;
        modal.close.disabled = false;
        modal.confirm.setAttribute("type","button");
      } else modal.content.replaceChildren();
      modal.error.hidden = true;
      modal.cancel.textContent = translate("common.close", "Закрыть"); modal.cancel.disabled = false;
      modal.confirm.removeAttribute("aria-disabled");
      modal.confirm.className = "board-task-primary";
      modal.confirm.textContent = translate("localWindow.reconcile", "Проверить результат"); modal.confirm.disabled = false;
      modal.confirm.onclick = () => void check(record);
    }
    function unknown(record) {
      record.state = "unknown";
      const announceEntry = !record.unknownAnnounced; record.unknownAnnounced = true;
      persistAfterAdmission(); unknownModal(record); updateNotices();
      if (announceEntry) announce(pendingTitle(null) + ".");
    }
    async function settle(record, receipt) {
      if (receipt?.requestId !== record.input.requestId || !["succeeded","rejected"].includes(receipt.status)) {
        unknown(record); return receipt;
      }
      if (record.argumentsHash && record.argumentsHash !== receipt.argumentsHash) throw new Error("Ответ относится к другой операции каталога.");
      record.argumentsHash = receipt.argumentsHash;
      operations.delete(record.input.requestId);
      if (pendingOrder === record) {
        trace.measure("ui-render", "folder-order-reconcile", () => showPendingOrder(null), record.input.requestId,
          undefined, { result: receipt.status });
      }
      if (receipt.status === "succeeded" && record.meta.retainedRequestId) operations.delete(record.meta.retainedRequestId);
      persistAfterAdmission(); updateNotices();
      if (receipt.status === "succeeded") {
        if (record.input.action === "import") transport.onImported?.();
        if (modal?.record === record) { modal.busy = false; closeModal({ terminal: true }); }
        if (!["import","reorder"].includes(record.input.action)) {
          const text = record.input.action === "remove"
            ? deletedFolderText(record.meta.folderName, receipt.result.members.length)
            : record.input.action === "move" ? translate(
              record.meta.targetName ? "workspace.folder.movedToFolder" : "workspace.folder.movedUnfiled",
              `Workspace „${record.meta.workspaceName}“ перемещён ${record.meta.targetName ? `в папку „${record.meta.targetName}“` : "в «Без папки»"}.`,
              { workspace: record.meta.workspaceName, folder: record.meta.targetName },
            )
            : record.input.action === "update" ? translate("workspace.folder.saved", `Папка «${receipt.result.folder.name}» сохранена.`, { folder: receipt.result.folder.name })
            : record.input.action === "rename" ? translate("workspace.folder.renamed", `Папка переименована в «${receipt.result.folder.name}».`, { folder: receipt.result.folder.name }) : translate("workspace.folder.created", `Папка «${receipt.result.folder.name}» создана.`, { folder: receipt.result.folder.name });
          toast(text);
        }
        if ((record.input.action !== "update" || !modal) && (record.meta.keyboard || record.readbackActivated)) focusAfter({ kind: "success", record, receipt });
      } else {
        if (record.input.action === "update") { await rejectedEditor(record,receipt); return receipt; }
        const message = !["remove","move"].includes(record.input.action)
          ? receipt.error.message
          : receipt.error.code === "FOLDER_STALE" || receipt.error.code === "FOLDER_ABSENT"
          ? record.input.action === "remove" ? translate("workspace.folder.changedMembers", "Состав папки изменился. Проверьте обновлённый список и подтвердите удаление ещё раз.") : translate("workspace.folder.moveTargetChanged", "Папка изменилась или удалена. Workspace не перемещён.")
          : record.input.action === "remove" ? translate("workspace.folder.deletionFailed", "Не удалось удалить папку. Изменения не применены.") : translate("workspace.folder.moveFailed", "Не удалось переместить Workspace. Изменения отменены.");
        if (modal?.record === record && record.input.action === "move") {
          modal.busy = false; closeModal({ terminal: true });
          errorNotice(message); focusResult({ kind: "failure",record,receipt }); return receipt;
        }
        if (modal?.record === record) {
          modal.busy = false; modal.dialog.setAttribute("aria-busy","false");
          if (record.input.action === "remove" && receipt.error.preview) readyRemoval(receipt.error.preview);
          else if (record.input.action === "remove" && receipt.error.code === "FOLDER_ABSENT") {
            modal.mode = "absent"; modal.title.textContent = translate("workspace.folder.alreadyDeleted", "Папка уже удалена в другом окне.");
            modal.summary.textContent = ""; modal.content.replaceChildren(); modal.confirm.hidden = true;
            modal.cancel.textContent = translate("common.close", "Закрыть"); modal.cancel.disabled = false;
            modal.error.hidden = true; modal.cancel.focus({ preventScroll: true }); return receipt;
          } else {
            modal.cancel.disabled = false; modal.confirm.disabled = false;
            modal.confirm.textContent = record.input.action === "remove" ? translate("workspace.folder.delete", "Удалить папку") : translate("workspace.folder.move", "Переместить");
          }
          errorInModal(message); modal.error.title = receipt.error.message;
          modal.confirm.focus({ preventScroll: true });
        } else { errorNotice(message); if (record.meta.keyboard || record.readbackActivated) focusResult({ kind: "failure",record,receipt }); }
      }
      return receipt;
    }
    async function settleOrder(record, receipt, snapshot) {
      const { requestId } = record.input;
      if (receipt?.requestId !== requestId || !["succeeded","rejected"].includes(receipt.status)
        || !/^[a-f0-9]{64}$/u.test(receipt.argumentsHash ?? "")
        || (record.argumentsHash && receipt.argumentsHash !== record.argumentsHash)) {
        throw new Error("Foreign folder receipt");
      }
      record.argumentsHash = receipt.argumentsHash;
      persistAfterAdmission();
      try {
        if (!snapshot || !transport.applyOrderSnapshot(snapshot)) {
          const fresh = await read("snapshot", { clientTraceId: requestId });
          if (!transport.applyOrderSnapshot(fresh)) throw new Error("Catalog readback is stale");
        }
      } catch (error) {
        if (receipt.status === "succeeded") throw error;
        // A refusal cancels the projection even if only the last known catalog is available.
      }
      return settle(record, receipt);
    }
    async function submit(action, payload, meta = {}, dropStarted) {
      if (blocked({ workspaceId: meta.workspaceId, folderId: meta.folderId })
        || action === "reorder" && hasPendingAction("reorder")
        || action === "move" && payload.target && blocked({ folderId: payload.target.id })) return null;
      if (action === "move" && payload.target) {
        const targetName = byId(payload.target.id)?.name;
        const row = [...rail.querySelectorAll("[data-workspace-folder-name]")].find(item => item.dataset.workspaceFolderName === targetName);
        if (row?.querySelector("details")?.open === false) { heldClosed.add(payload.target.id); persistClosed(); }
      }
      const input = { requestId: crypto.randomUUID(), action, payload };
      const record = { input, meta, state: "pending" };
      operations.set(input.requestId,record);
      try { persist(); } catch (error) {
        operations.delete(input.requestId); errorInModal(translate("workspace.folder.requestNotSaved", "Не удалось сохранить исходный запрос. Команда не отправлена.")); return null;
      }
      if (action === "reorder") {
        trace.measure("ui-render", "folder-order-project", () => showPendingOrder(record), input.requestId);
        const projected = folderPlacements;
        trace.afterPaint("ui-render", "folder-order-first-paint", dropStarted ?? trace.now(), input.requestId,
          {}, null, () => rail.checkVisibility() && samePlacements(projected, folderPlacements));
      }
      if (modal && ["remove","move","rename","update"].includes(action)) {
        modal.record = record; modal.busy = true; modal.dialog.setAttribute("aria-busy","true");
        modal.cancel.disabled = true; modal.confirm.setAttribute("aria-disabled","true");
        if (modal.editor) {
          modal.name.disabled = modal.comment.disabled = modal.minimum.disabled = modal.close.disabled = true;
          modal.rules.fields.disabled = true;
          modal.confirm.disabled = true;
          modal.error.hidden = true;
        }
        modal.confirm.textContent = action === "remove" ? translate("workspace.folder.deleting", "Удаляем папку…") : action === "move" ? translate("workspace.folder.moving", "Перемещаем…") : "Сохраняется…";
      }
      updateNotices();
      announce(action === "remove" ? translate("workspace.folder.deleting", "Удаляем папку…") : action === "move"
        ? translate(
          meta.targetName ? "workspace.folder.movingToFolder" : "workspace.folder.movingUnfiled",
          `Перемещаем Workspace „${meta.workspaceName}“ ${meta.targetName ? `в папку „${meta.targetName}“` : "в «Без папки»"}…`,
          { workspace: meta.workspaceName, folder: meta.targetName },
        ) : translate("workspace.folder.saving", "Сохраняем каталог…"));
      try {
        const alias = action === "move" ? "move-workspace-to-folder" : action === "rename" ? "rename-workspace-folder" : "mutate-workspace-folder";
        const params = alias === "mutate-workspace-folder" ? input : { requestId: input.requestId, ...payload };
        const response = await read(alias, action === "reorder" ? { ...params, clientTraceId: input.requestId } : params);
        if (action === "reorder") return await settleOrder(record, response.workspaceFolderOperation, response);
        try { transport.applySnapshot(response); }
        catch { errorNotice(translate("workspace.folder.cannotRefresh", "Получен результат операции. Не удалось обновить каталог.")); }
        return await settle(record,response.workspaceFolderOperation);
      } catch {
        unknown(record);
        if (action === "reorder") void check(record, false);
        return { requestId: input.requestId, status: "unknown" };
      }
    }
    async function check(record, activated = true) {
      if (inFlight.has(record.input.requestId)) return;
      if (activated) record.readbackActivated = true;
      const isOrder = record.input.action === "reorder";
      record.restoreDraftRequested = false; delete record.readError;
      inFlight.add(record.input.requestId); record.state = "checking"; persistAfterAdmission(); updateNotices();
      if (modal?.record === record) { modal.confirm.setAttribute("aria-disabled","true"); modal.confirm.textContent = translate("workspace.folder.checkPending", "Проверяем…"); }
      try {
        const receipt = await read("workspace-folder-result",{ ...record.input,
          ...(isOrder ? { clientTraceId: record.input.requestId } : {}),
          ...(record.argumentsHash ? { expectedArgumentsHash: record.argumentsHash } : {}) });
        if (receipt.requestId !== record.input.requestId || !/^[a-f0-9]{64}$/u.test(receipt.argumentsHash ?? "")
          || record.argumentsHash && record.argumentsHash !== receipt.argumentsHash) throw new Error("Foreign folder receipt");
        record.argumentsHash = receipt.argumentsHash; persistAfterAdmission();
        if (receipt.status === "unknown") {
          unknown(record);
          if (!record.stillAnnounced) { record.stillAnnounced = true; announce(translate("workspace.folder.resultPending", "Результат всё ещё не подтверждён.")); persistAfterAdmission(); }
        } else if (isOrder) {
          await settleOrder(record, receipt);
        } else {
          try { const snapshot = await read("snapshot",{}); transport.applySnapshot(snapshot); }
          catch { errorNotice(translate("workspace.folder.confirmedCannotRefresh", "Результат подтверждён. Не удалось обновить каталог.")); }
          await settle(record,receipt);
        }
      } catch {
        unknown(record);
        const message = translate("workspace.folder.resultNotChecked", "Не удалось проверить результат. Повторная команда не отправлена.");
        if (modal?.record === record) errorInModal(message);
        else { record.readError = message; persistAfterAdmission(); updateNotices(); }
      } finally { inFlight.delete(record.input.requestId); }
    }
    function openShell(mode, title, origin) {
      if (modal) return null;
      const dialog = node("dialog","",{ class: "task-delete-modal folder-catalog-dialog", "data-folder-dialog": mode,
        "aria-labelledby": "folder-catalog-title", "aria-describedby": "folder-catalog-summary folder-catalog-helper" });
      const body = node("section"), footer = node("footer");
      const heading = node("h2",title,{ id: "folder-catalog-title" });
      const summary = node("p","",{ id: "folder-catalog-summary" });
      const helper = node("p","",{ id: "folder-catalog-helper" });
      const error = node("p","",{ role: "alert", class: "folder-catalog-alert" }); error.hidden = true;
      const content = node("div","",{ class: "folder-catalog-content" });
      const cancel = node("button",translate("common.cancel", "Отмена"),{ type: "button", class: "board-task-quiet", autofocus: "" });
      const confirm = node("button","",{ type: "button", class: mode === "remove" ? "task-delete-confirm" : "board-task-primary" });
      body.append(node("p",mode === "move" ? "Workspace" : translate("workspace.folder.workspacePlural", "Папка воркспейсов"),{ class: "eyebrow" }),heading,summary,helper,content,error);
      footer.append(cancel,confirm); dialog.append(body,footer); document.body.append(dialog);
      modal = { dialog, title: heading, summary, helper, content, error, cancel, confirm, mode, origin, busy: false, record: null };
      cancel.onclick = () => closeModal();
      dialog.addEventListener("cancel",event => { event.preventDefault(); closeModal(); });
      dialog.addEventListener("click",event => {
        const rect = dialog.getBoundingClientRect();
        if (event.target === dialog && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) closeModal();
      });
      dialog.showModal(); cancel.focus(); return modal;
    }
    function readyRemoval(preview) {
      if (!modal || !preview.folder) return;
      const current = modal; current.mode = "remove"; current.preview = preview;
      current.title.textContent = translate("workspace.folder.deleteTitle", `Удалить папку «${preview.folder.name}»?`, { folder: preview.folder.name });
      current.summary.textContent = preview.members.length ? translate("workspace.folder.deleteSummary", `Папка будет удалена. ${movement(preview.members.length)}`, { count: preview.members.length }) : translate("workspace.folder.emptyDelete", "Папка пуста. Будет удалена только папка.");
      current.helper.textContent = translate("workspace.folder.retained", "Воркспейсы, потоки, задачи, файлы и история сохранятся.");
      current.content.replaceChildren();
      if (preview.members.length) {
        const list = node("ul");
        for (const member of preview.members) list.append(node("li",member.name,{ title: member.name, "aria-label": member.name }));
        current.content.append(node("p",translate("workspace.folder.movedCount", `Будут перемещены в «Без папки» — ${preview.members.length}`, { count: preview.members.length })),list);
      }
      current.cancel.disabled = false; current.confirm.disabled = preview.childFolders !== 0;
      if (preview.childFolders !== 0) errorInModal(translate("workspace.folder.unsupportedStructure", "Структура папки не поддерживается. Удаление недоступно."));
      current.confirm.removeAttribute("aria-disabled");
      current.confirm.className = "task-delete-confirm"; current.confirm.textContent = translate("workspace.folder.delete", "Удалить папку");
      current.confirm.onclick = () => {
        if (current.busy || current.confirm.disabled) return;
        void submit("remove",{ folderId: preview.folder.id, previewToken: preview.token },{
          folderId: preview.folder.id, folderName: preview.folder.name, keyboard: true,
          origin: current.origin, folderIndex: model.folders.findIndex(item => item.id === preview.folder.id),
        });
      };
    }
    async function openRemove(id,origin) {
      if (blocked({ folderId: id })) return;
      const folder = byId(id); if (!folder) return;
      const current = openShell("remove",translate("workspace.folder.deleteTitle", `Удалить папку «${folder.name}»?`, { folder: folder.name }),origin); if (!current) return;
      current.summary.textContent = translate("workspace.folder.checkingContents", "Проверяем содержимое папки…");
      current.summary.setAttribute("role","status"); current.summary.setAttribute("aria-live","polite"); current.summary.setAttribute("aria-atomic","true");
      current.confirm.textContent = translate("workspace.folder.delete", "Удалить папку"); current.confirm.disabled = true;
      const preview = async () => {
        try {
          current.confirm.disabled = true;
          const value = await read("workspace-folder-preview",{ folderId: id });
          if (modal !== current) return;
          if (value.absent) {
            transport.applySnapshot(await read("snapshot",{}));
            if (byId(id)) throw new Error("Отсутствие папки пока не подтверждено snapshot.");
            current.title.textContent = translate("workspace.folder.alreadyDeleted", "Папка уже удалена в другом окне."); current.summary.textContent = "";
            current.confirm.hidden = true; current.cancel.textContent = translate("common.close", "Закрыть");
          } else { current.error.hidden = true; readyRemoval(value); }
        } catch {
          if (modal !== current) return;
          current.summary.textContent = "";
          errorInModal(translate("workspace.folder.contentsFailed", "Не удалось проверить содержимое папки."));
          current.confirm.className = "board-task-primary"; current.confirm.textContent = translate("transfer.checkAgain", "Проверить снова");
          current.confirm.disabled = false; current.confirm.onclick = () => void preview();
        }
      };
      await preview();
    }
    function openMove(id,origin) {
      if (!model || blocked({ workspaceId: id })) return;
      const source = workspace(id); if (!source || source.kind === "system") return;
      const initialSource = byName(source.settings?.catalogFolder)?.id ?? null;
      const current = openShell("move",translate("workspace.folder.moveWorkspace", "Переместить Workspace"),origin); if (!current) return;
      current.summary.textContent = source.name;
      const label = node("label",translate("workspace.folder.folder", "Папка"),{ for: "folder-catalog-target" });
      const select = node("select","",{ id: "folder-catalog-target", "aria-label": translate("workspace.folder.folder", "Папка") });
      select.append(node("option",translate("workspace.folder.unfiled", "Без папки"),{ value: "" }));
      const choices = new Map(model.folders.map(folder => [folder.id,{ ...folder }]));
      for (const folder of choices.values()) select.append(node("option",folder.name,{ value: folder.id, title: folder.name }));
      select.value = initialSource || ""; current.content.append(label,select);
      current.confirm.textContent = translate("workspace.folder.move", "Переместить"); current.confirm.disabled = true;
      select.onchange = () => { current.confirm.disabled = select.value === (initialSource || ""); };
      current.confirm.onclick = () => {
        if (current.busy || current.confirm.disabled) return;
        const destination = choices.get(select.value) ?? null;
        void submit("move",{ workspaceId: id, sourceFolderId: initialSource,
          target: destination ? { id: destination.id, revision: destination.revision } : null },{
          workspaceId: id, workspaceName: source.name, targetName: destination?.name ?? "", targetId: destination?.id ?? null,
          origin, keyboard: true,
        });
      };
    }
    function editorReady(current) {
      current.busy = false; current.refreshing = false; current.mode = "edit"; current.record = null;
      current.title.textContent = translate("workspace.folder.edit", "Редактирование папки");
      current.dialog.setAttribute("aria-busy","false");
      current.name.disabled = current.comment.disabled = current.minimum.disabled = current.close.disabled = current.cancel.disabled = false;
      current.rules.fields.disabled = false;
      current.rules.fields.hidden = !current.rules.base;
      current.confirm.disabled = false; current.confirm.removeAttribute("aria-disabled");
      current.confirm.setAttribute("type","submit"); current.confirm.onclick = null;
      current.summary.hidden = current.helper.hidden = true;
      for (const label of current.labels) label.hidden = false;
      current.confirm.textContent = translate("common.save", "Сохранить"); current.cancel.textContent = translate("common.cancel", "Отмена");
    }
    function folderRuleDraft({ rules }) {
      if (!rules.base) return rules.restored;
      const own = rules.input.value === rules.base.value ? null
        : { expectedRevision: rules.base.revision, content: rules.input.value };
      const links = [...rules.checks].filter(([id, input]) => input.checked !== rules.base.linked.has(id))
        .map(([ruleId, input]) => ({ ruleId, enabled: input.checked }));
      return own || links.length ? { ...(own ? { own } : {}), ...(links.length ? { links } : {}) } : null;
    }
    async function loadFolderRules(current, { preserveDraft = false } = {}) {
      const state = current.rules;
      const request = state.request = Symbol();
      const result = await read("read-context-rules", { scopeType: "folder", scopeId: current.base.id, includeLibrary: true });
      if (modal !== current || state.request !== request || current.mode !== "edit" || current.busy) return;
      const draft = preserveDraft ? folderRuleDraft(current) : null;
      if (result?.target?.id !== current.base.id || !Array.isArray(result.rules)) {
        if (draft) throw new Error(translate("workspace.folder.rulesUnavailable", "Правила папки недоступны."));
        return;
      }
      const { own, links, policies = [] } = result.target;
      const linked = new Set([...links, ...policies.filter(rule => rule.direct)].map(rule => rule.id));
      state.input.value = own?.content ?? "";
      state.base = { revision: own?.revision ?? 0, value: state.input.value, linked };
      if (draft?.own) state.input.value = draft.own.content;
      const changes = new Map(draft?.links?.map(link => [link.ruleId, link.enabled]));
      state.checks.clear();
      const rules = window.AgentHubContextRules.orderedRules(policies, result.rules);
      state.list.replaceChildren(...rules.map(rule => {
        const check = node("input", "", { type: "checkbox", role: "switch" });
        check.checked = changes.get(rule.id) ?? linked.has(rule.id);
        check.disabled = rule.locked === true;
        state.checks.set(rule.id, check);
        const label = node("label", "", { class: "folder-rule-choice setting-switch" });
        label.append(check, node("span", rule.name, { class: "switch-text" }),
          node("span", "", { class: "switch-track", "aria-hidden": "true" }));
        return label;
      }));
      state.list.hidden = !rules.length;
      state.empty.hidden = rules.length > 0;
      state.restored = null;
      state.fields.hidden = false;
    }
    async function refreshEditor(current, rejection = null) {
      if (modal !== current || current.refreshing) return;
      current.refreshing = true; current.confirm.disabled = true;
      current.retry?.remove(); current.retry = null;
      try {
        const catalog = await read("workspace-folder-catalog",{});
        if (modal !== current) return;
        if (catalog?.version !== 1 || !Array.isArray(catalog.folders)) throw new Error("Incomplete folder catalog");
        const latest = catalog.folders.find(folder => folder.id === current.base.id);
        if (!latest) {
          current.mode = "absent";
          current.error.hidden = false; current.error.textContent = translate("workspace.folder.missing", "Папка больше не существует");
          current.name.disabled = current.comment.disabled = current.minimum.disabled = current.confirm.disabled = true;
          current.rules.fields.disabled = true;
          current.cancel.textContent = translate("common.close", "Закрыть"); current.cancel.focus({ preventScroll: true });
          return;
        }
        if (!Number.isSafeInteger(latest.revision) || latest.revision < 1 || typeof latest.name !== "string") throw new Error("Invalid folder identity");
        const commentChanged = String(latest.comment ?? "") !== String(current.base.comment ?? "");
        const rulesStale = rejection?.code === "FOLDER_RULES_STALE";
        const stale = latest.revision !== current.base.revision || ["FOLDER_STALE","FOLDER_ABSENT"].includes(rejection?.code);
        const draftMinimum = readFolderMinimum(current.minimum);
        if (draftMinimum === folderMinimum(current.base)) {
          current.minimum.value = String(folderMinimum(latest));
        }
        current.base = { ...latest, comment: String(latest.comment ?? "") };
        if (folderRuleDraft(current) || rulesStale) await loadFolderRules(current, { preserveDraft: true });
        else if (!current.rules.base) await loadFolderRules(current, { preserveDraft: true }).catch(() => {});
        if (modal !== current) return;
        current.error.hidden = false;
        current.error.textContent = rulesStale ? translate("workspace.folder.rulesChanged", "Правила папки изменились. Проверьте черновик и сохраните изменения ещё раз.")
          : stale ? translate("workspace.folder.closedFolderChanged", "Папка изменилась в другом окне. Ваши значения сохранены. Проверьте их и нажмите „Сохранить изменения“ ещё раз.") : rejection?.message || translate("workspace.folder.reviewValues", "Проверьте значения и сохраните изменения.");
        current.summary.hidden = !stale; current.summary.textContent = translate("workspace.folder.currentName", `Сейчас: „${latest.name}“`, { name: latest.name });
        current.helper.hidden = !commentChanged; current.helper.textContent = commentChanged ? translate("workspace.folder.commentChanged", "Комментарий в каталоге также изменён.") : "";
        current.confirm.textContent = stale || rulesStale ? translate("common.saveChanges", "Сохранить изменения") : translate("common.save", "Сохранить"); current.confirm.disabled = false;
      } catch {
        if (modal !== current) return;
        current.error.hidden = false; current.error.textContent = translate("workspace.folder.folderRefreshFailed", "Не удалось обновить сведения о папке. Ваши значения сохранены.");
        current.retry = node("button",translate("transfer.checkAgain", "Проверить снова"),{ type: "button", class: "board-task-quiet" });
        current.retry.onclick = () => void refreshEditor(current,rejection); current.content.append(current.retry);
      } finally { current.refreshing = false; }
    }
    async function rejectedEditor(record,receipt) {
      // Reload/readback restores only a notice. The explicit draft action may
      // restore this editor; it never replays the rejected mutation.
      let restored = false;
      if (!modal && record.restoreDraftRequested) {
        openFolderEditor(record.meta.folderId,record.meta.origin,record.meta);
        if (modal?.editor && modal.base.id === record.meta.folderId) { modal.retainedRecord = record; restored = true; }
      }
      if (!modal?.editor || modal.base.id !== record.meta.folderId
        || !restored && modal.record !== record && modal.retainedRecord !== record) {
        record.state = "draft"; record.terminalReceipt = receipt;
        operations.set(record.input.requestId,record); persistAfterAdmission(); updateNotices();
        if (!record.draftAnnounced) { record.draftAnnounced = true; announce(translate("workspace.folder.draftAnnounced", "Изменения папки не сохранены. Черновик сохранён.")); persistAfterAdmission(); }
        return;
      }
      const current = modal;
      editorReady(current);
      current.error.hidden = false; current.error.textContent = receipt.error.message;
      if (restored || ["FOLDER_STALE","FOLDER_ABSENT","FOLDER_RULES_STALE"].includes(receipt.error.code)) await refreshEditor(current,receipt.error);
      else if (["FOLDER_NAME_REQUIRED","FOLDER_NAME_EXISTS"].includes(receipt.error.code)) current.name.focus({ preventScroll: true });
      else if (receipt.error.code === "FOLDER_COMMENT_INVALID") current.comment.focus({ preventScroll: true });
      else if (receipt.error.code === "FOLDER_MINIMUM_INVALID") current.minimum.focus({ preventScroll: true });
    }
    function openFolderEditor(id,origin,restored = null) {
      const folder = byId(id) || restored?.base;
      if (!folder || modal || blocked({ folderId: id })) return;
      const dialog = node("dialog","",{ class: "workspace-card-modal", "data-folder-dialog": "edit", "aria-labelledby": "folder-editor-title" });
      const form = node("form"), header = node("header"), titleBlock = node("div");
      const title = node("h2",translate("workspace.folder.edit", "Редактирование папки"),{ id: "folder-editor-title" });
      titleBlock.append(node("p",translate("workspace.folder.workspace", "Папка Workspace"),{ class: "eyebrow" }),title);
      const close = node("button","",{ type: "button", class: "icon-button", "aria-label": translate("common.close", "Закрыть"), "data-folder-edit-close": "" });
      close.append(window.AgentHubModalOverlays.createPhosphorXIcon(document)); header.append(titleBlock,close);
      const content = node("section","",{ class: "workspace-card-fields" });
      const nameLabel = node("label"), commentLabel = node("label"), minimumLabel = node("label");
      const name = node("input","",{ type: "text", required: "", maxlength: "80", "data-folder-edit-name": "" });
      const comment = node("textarea","",{ rows: "4", maxlength: "1000", "data-folder-edit-comment": "" });
      const minimum = node("input", "", { type: "number", min: "0", step: "1",
        max: String(Number.MAX_SAFE_INTEGER), "data-folder-edit-minimum": "" });
      nameLabel.append(node("span",translate("workspace.folder.name", "Наименование")),name); commentLabel.append(node("span",translate("workspace.folder.comment", "Комментарий")),comment);
      minimumLabel.append(node("span", translate("workspace.folder.minimum", "Минимум видимых Workspace")), minimum);
      const summary = node("p","",{ hidden: "" }), helper = node("p","",{ hidden: "" });
      const error = node("p","",{ role: "alert", "aria-atomic": "true", class: "folder-catalog-alert", hidden: "" });
      const fields = node("fieldset", "", { class: "settings-rule-fields", hidden: "", "data-folder-rules": "" });
      const rulesLabel = node("label");
      const rulesInput = node("textarea", "", { rows: "4", "data-folder-edit-rules": "", spellcheck: "false" });
      rulesLabel.append(node("span", translate("workspace.folder.customRules", "Собственные правила")), rulesInput);
      const links = node("div", "", { class: "settings-rule-links", role: "group", "aria-label": translate("workspace.folder.linkedRules", "Подключённые правила") });
      const empty = node("p", translate("workspace.folder.noSharedRules", "Общих правил пока нет."));
      fields.append(node("legend", translate("workspace.folder.rules", "Правила")), rulesLabel, node("p", translate("workspace.folder.linkedRules", "Подключённые правила")), links, empty);
      content.append(nameLabel,commentLabel,minimumLabel,error,summary,helper,fields);
      const footer = node("footer"), cancel = node("button",translate("common.cancel", "Отмена"),{ type: "button", class: "board-task-quiet" });
      const confirm = node("button",translate("common.save", "Сохранить"),{ type: "submit", class: "board-task-primary" });
      footer.append(cancel,confirm); form.append(header,content,footer); dialog.append(form);
      const base = { ...(restored?.base || folder), comment: String((restored?.base || folder).comment ?? "") };
      name.value = restored?.draft?.name ?? base.name; comment.value = restored?.draft?.comment ?? base.comment;
      minimum.value = String(restored?.draft?.minimumVisibleWorkspaces ?? folderMinimum(base));
      const current = { dialog,form,title,content,summary,helper,error,cancel,confirm,close,name,comment,minimum,
        rules: { fields, input: rulesInput, list: links, empty, checks: new Map(), restored: restored?.draft?.rules },
        labels: [nameLabel,commentLabel,minimumLabel], base,origin,editor: true,mode: "edit",busy: false,record: null };
      modal = current;
      const closeEditor = () => closeModal();
      cancel.onclick = close.onclick = closeEditor;
      dialog.addEventListener("cancel",event => { event.preventDefault(); closeEditor(); });
      dialog.addEventListener("click",event => {
        const rect = dialog.getBoundingClientRect();
        if (event.target === dialog && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) closeEditor();
      });
      const showMinimumError = () => {
        errorInModal(translate("workspace.folder.minimumInvalid", "Введите целое число от 0 до 9007199254740991."));
        minimum.focus();
      };
      minimum.addEventListener("invalid", event => { event.preventDefault(); showMinimumError(); });
      form.addEventListener("submit",event => {
        event.preventDefault();
        if (modal !== current || current.busy || current.refreshing || current.mode !== "edit" || current.confirm.disabled) return;
        const rules = folderRuleDraft(current);
        const draft = { name: name.value, comment: comment.value, ...(rules ? { rules } : {}) };
        const normalizedName = window.AgentHubStreamTabs.normalizeWorkspaceFolderName(draft.name);
        if (!normalizedName || draft.name.length > 80) { errorInModal(translate("workspace.folder.nameLength", "Введите наименование длиной не больше 80 символов.")); name.focus(); return; }
        if (draft.comment.length > 1000) { errorInModal(translate("workspace.folder.commentLength", "Комментарий должен содержать не больше 1000 символов.")); comment.focus(); return; }
        const count = readFolderMinimum(minimum);
        if (count === null) { showMinimumError(); return; }
        if (count !== folderMinimum(current.base)) draft.minimumVisibleWorkspaces = count;
        if (!rules && !Object.hasOwn(draft, "minimumVisibleWorkspaces") && normalizedName === current.base.name
          && draft.comment.trim() === current.base.comment) { closeEditor(); return; }
        void submit("update",{ folderId: id, expectedRevision: current.base.revision, ...draft },{
          folderId: id, folderName: current.base.name, origin,keyboard: true,base: { ...current.base },draft,
          retainedRequestId: current.retainedRecord?.input.requestId,
        });
      });
      document.body.append(dialog); dialog.showModal(); name.focus();
      if (!restored) void loadFolderRules(current).catch(error => {
        if (modal === current && !current.busy && !/доступна владельцу/u.test(error.message)) {
          errorInModal(translate("workspace.folder.rulesFailed", "Не удалось загрузить правила папки."));
        }
      });
    }
    function validTarget(event) {
      if (!drag || !event.dataTransfer?.types.includes(MIME)) return null;
      const row = event.target.closest(".task-workspace-folder-summary");
      if (!row || event.target.closest("button")) return null;
      const folder = byName(row.closest("[data-workspace-folder-name]")?.dataset.workspaceFolderName);
      if (!folder || folder.id === drag.sourceFolderId || blocked({ folderId: folder.id })) return null;
      return { row, folder };
    }
    function positionOrderMarker() {
      const { row, after } = orderTarget;
      const direction = after ? "nextElementSibling" : "previousElementSibling";
      let neighbor = row[direction];
      while (neighbor && !isCatalogRow(neighbor)) neighbor = neighbor[direction];

      const bounds = row.getBoundingClientRect();
      const edge = after ? bounds.bottom : bounds.top;
      const neighborBounds = neighbor?.getBoundingClientRect();
      const opposite = neighborBounds ? (after ? neighborBounds.top : neighborBounds.bottom) : edge;
      const center = (edge + opposite) / 2;
      const space = Math.max(2.5, Math.abs(edge - opposite) / 2 + 1);
      const railBounds = rail.getBoundingClientRect();
      const frameStyle = item => getComputedStyle(item.querySelector(":scope > details") ?? item);
      const above = frameStyle((after ? row : neighbor) ?? row);
      const below = frameStyle((after ? neighbor : row) ?? row);
      orderMarker.style.setProperty("--drop-corner-before", above.borderBottomLeftRadius);
      orderMarker.style.setProperty("--drop-corner-after", below.borderTopLeftRadius);
      orderMarker.style.setProperty("--drop-frame-space", space + "px");
      orderMarker.style.visibility = center < railBounds.top || center > railBounds.bottom ? "hidden" : "";
      orderMarker.style.top = center + "px";
      orderMarker.style.left = (bounds.left - space) + "px";
      orderMarker.style.width = (bounds.width + 2 * space) + "px";
    }

    function setOrderTarget(target) {
      if (target?.marker === orderTarget?.marker && target?.after === orderTarget?.after) return;
      if (orderTarget) {
        orderTarget.marker.removeAttribute("data-folder-order-target");
        orderMarker.remove();
        window.removeEventListener("scroll", positionOrderMarker, true);
      }
      orderTarget = target;
      if (!target) return;
      target.marker.dataset.folderOrderTarget = target.after ? "after" : "before";
      positionOrderMarker();
      target.marker.append(orderMarker);
      orderMarker.showPopover();
      window.addEventListener("scroll", positionOrderMarker, true);
    }
    function clearOrderDrag() {
      const source = orderDrag?.row;
      source?.removeEventListener("dragend", clearOrderDrag);
      source?.removeAttribute("data-folder-order-source");
      orderDrag = null;
      setOrderTarget(null);
    }
    const isCatalogRow = row => row.matches(".task-workspace-item[data-workspace-select]")
      || byId(row.dataset.workspaceFolderId);
    const catalogRows = () => [...rail.children].filter(isCatalogRow);

    function orderDestination(event) {
      if (!event.dataTransfer?.types.includes(FOLDER_ORDER_MIME)) return null;
      const summary = event.target.closest("summary[draggable=true]");
      const row = summary?.closest("[data-workspace-folder-id]")
        ?? event.target.closest(".task-workspace-item[data-workspace-select]");
      if (row?.parentElement === rail && isCatalogRow(row)) {
        if (row.dataset.workspaceFolderId === orderDrag.id) return null;
        const anchor = summary ?? row;
        const rect = anchor.getBoundingClientRect();
        const after = event.clientY >= rect.top + rect.height / 2;
        return { row, marker: after ? row : anchor, after };
      }
      if (event.target !== rail) return null;
      const rows = catalogRows();
      const next = rows.find(item => event.clientY <= item.getBoundingClientRect().top);
      const adjacent = next ?? rows.at(-1);
      if (!adjacent || adjacent.dataset.workspaceFolderId === orderDrag.id) return null;
      const marker = next ? adjacent.querySelector("summary[draggable=true]") ?? adjacent : adjacent;
      return { row: adjacent, marker, after: !next };
    }
    rail.addEventListener("dragstart",event => {
      const summary = event.target.closest("summary[draggable=true]");
      const id = summary?.closest("[data-workspace-folder-id]")?.dataset.workspaceFolderId;
      if (summary && byId(id)) {
        if (!transport || !Array.isArray(model?.placements) || hasPendingAction("reorder")) {
          event.preventDefault(); return;
        }
        clearDrag();
        clearOrderDrag();
        orderDrag = { id, row: summary };
        // An activity update can detach the source before its native dragend.
        summary.addEventListener("dragend", clearOrderDrag);
        event.dataTransfer.setData(FOLDER_ORDER_MIME, id);
        event.dataTransfer.effectAllowed = "move";
        summary.setAttribute("data-folder-order-source", "");
        return;
      }
      const row = event.target.closest(".task-workspace-item[data-workspace-select]");
      if (!row) return;
      if (!row.draggable || event.target.closest("button,input,select,[data-mobile-workspace-edit]")) { event.preventDefault(); return; }
      const source = workspace(row.dataset.workspaceSelect); if (!source) { event.preventDefault(); return; }
      clearOrderDrag();
      clearDrag(); drag = { nonce: crypto.randomUUID(), workspaceId: source.id, workspaceName: source.name,
        sourceFolderId: byName(source.settings?.catalogFolder)?.id ?? null };
      event.dataTransfer.setData(MIME,drag.nonce); event.dataTransfer.effectAllowed = "move";
      row.setAttribute("data-folder-drag-source","");
    });
    rail.addEventListener("dragover",event => {
      if (orderDrag) {
        const target = orderDestination(event);
        setOrderTarget(target);
        if (target) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; }
        return;
      }
      rail.querySelectorAll("[data-folder-drop-target]").forEach(row => row.removeAttribute("data-folder-drop-target"));
      const target = validTarget(event);
      if (!target) { if (drag) event.dataTransfer.dropEffect = "none"; return; }
      event.preventDefault(); event.dataTransfer.dropEffect = "move"; target.row.setAttribute("data-folder-drop-target","");
    });
    rail.addEventListener("drop",event => {
      if (orderDrag) {
        const dropStarted = trace.now();
        const target = orderDestination(event), source = orderDrag.id;
        const matches = event.dataTransfer?.getData(FOLDER_ORDER_MIME) === source;
        clearOrderDrag();
        if (!target || !matches) return;
        event.preventDefault();
        const rows = catalogRows();
        const from = rows.findIndex(row => row.dataset.workspaceFolderId === source);
        const boundary = rows.indexOf(target.row) + Number(target.after);
        if (from < 0 || boundary === from || boundary === from + 1) return;
        const [moved] = rows.splice(from, 1);
        rows.splice(boundary - Number(boundary > from), 0, moved);
        let slot = 0;
        const placements = [];
        for (const row of rows) {
          if (row.dataset.workspaceSelect) slot += 1;
          else placements.push({ id: row.dataset.workspaceFolderId, slot });
        }
        void submit("reorder", { expectedRevision: model.revision, placements }, {}, dropStarted);
        return;
      }
      const target = validTarget(event), source = drag;
      if (!target || event.dataTransfer.getData(MIME) !== source?.nonce) { clearDrag(); return; }
      event.preventDefault();
      const collapsed = !target.row.parentElement.open;
      if (collapsed) heldClosed.add(target.folder.id);
      persistClosed();
      clearDrag();
      void submit("move",{ workspaceId: source.workspaceId, sourceFolderId: source.sourceFolderId,
        target: { id: target.folder.id, revision: target.folder.revision } },{
          workspaceId: source.workspaceId, workspaceName: source.workspaceName, targetId: target.folder.id,
          targetName: target.folder.name, keyboard: false,
        });
    });
    rail.addEventListener("dragend",clearDrag);
    document.addEventListener("dragover",event => {
      if (orderDrag && !rail.contains(event.target)) setOrderTarget(null);
      if (drag && !rail.contains(event.target)) rail.querySelectorAll("[data-folder-drop-target]")
        .forEach(row => row.removeAttribute("data-folder-drop-target"));
    });
    rail.addEventListener("toggle",event => {
      const folder = byName(event.target.closest("[data-workspace-folder-name]")?.dataset.workspaceFolderName);
      if (folder && event.isTrusted && event.target.open) { heldClosed.delete(folder.id); persistClosed(); }
    },true);
    updateNotices();
    return {
      configure(value) { transport = value; },
      beforeRender() {
        const active = document.activeElement;
        const row = active?.closest?.("[data-workspace-select], [data-workspace-folder-name]");
        return { active, workspaceId: row?.dataset.workspaceSelect, folderId: row?.dataset.workspaceFolderId,
          memberToggle: active?.hasAttribute("data-folder-members-toggle"),
          inRail: rail.contains(active), scrollTop: rail.scrollTop, parentScrollTop: rail.parentElement.scrollTop };
      },
      afterRender(saved) {
        if (!saved) return;
        if (orderTarget && !orderMarker.matches(":popover-open")) setOrderTarget(null);
        rail.scrollTop = saved.scrollTop; rail.parentElement.scrollTop = saved.parentScrollTop;
        if (!saved.inRail || document.activeElement === saved.active
          || document.activeElement !== document.body && document.activeElement?.isConnected) return;
        const rows = saved.workspaceId ? [...rail.querySelectorAll("[data-workspace-select]")]
          : [...rail.querySelectorAll("[data-workspace-folder-name]")];
        const row = rows.find(item => saved.workspaceId ? item.dataset.workspaceSelect === saved.workspaceId
          : item.dataset.workspaceFolderId === saved.folderId);
        const target = (saved.active?.isConnected ? saved.active : null)
          || (saved.memberToggle ? row?.querySelector("[data-folder-members-toggle]") : null)
          || row?.querySelector(saved.workspaceId ? "[data-mobile-workspace-select]" : "summary") || row
          || rail.querySelector("summary,[tabindex],button");
        target?.focus({ preventScroll: true });
      },
      setCatalog(value) {
        if (!value || value.version !== 1 || !Array.isArray(value.folders)) return null;
        if (model?.revision === value.revision) return null;
        const foldersChanged = !model || value.folders.length !== foldersById.size
          || value.folders.some(folder => {
            const previous = foldersById.get(folder.id);
            return previous?.revision !== folder.revision || folderMinimum(previous) !== folderMinimum(folder);
          });
        const previous = folderPlacements;
        const previouslyOrdered = Array.isArray(model?.placements);
        model = value;
        clearOrderDrag();
        if (foldersChanged) {
          clearDrag();
          const ids = new Set(value.folders.map(folder=>folder.id));
          for (const id of heldClosed) if (!ids.has(id)) heldClosed.delete(id);
          persistClosed();
          foldersById = new Map(value.folders.map(folder => [folder.id, folder]));
          foldersByName = new Map(value.folders.map(folder => [folder.name, folder]));
        }
        projectPlacements();
        if (foldersChanged) return "folders";
        if (previouslyOrdered !== Array.isArray(value.placements) || !samePlacements(previous, folderPlacements)) return "order";
        return null;
      },
      get ready() { return Boolean(model && transport); },
      get revision() { return model?.revision ?? null; },
      names: () => model?.folders.map(folder => folder.name) ?? null,
      get canReorder() { return Array.isArray(model?.placements); },
      placements: () => folderPlacements,
      membersExpanded: id => expandedMembers.has(id),
      toggleMembers(id) {
        if (expandedMembers.has(id)) expandedMembers.delete(id);
        else expandedMembers.add(id);
        savePreference("expanded-members", [...expandedMembers]);
      },
      folders: () => model?.folders ?? [],
      minimumVisibleWorkspaces: name => folderMinimum(byName(name)),
      folder: byName, folderById: byId, blocked, decorate, openRemove, openMove, openFolderEditor,
      hasPendingAction,
      keepClosed: name => heldClosed.has(byName(name)?.id),
      async createFolder(name) { return submit("create",{ name },{ folderName: name }); },
      async renameFolder(folder,name,origin) { return submit("rename",{ folderId: folder.id, expectedRevision: folder.revision, name },{ folderId: folder.id, folderName: folder.name, origin, keyboard: true }); },
      async importLegacy(names) { return submit("import",{ names },{}); },
      submit, clearDrag,
    };
  }
  window.AgentHubWorkspaceFolders = Object.freeze({ create });
})();
