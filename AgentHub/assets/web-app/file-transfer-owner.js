"use strict";

(() => {
  const ui = () => window.AgentHubInterfaceLanguage;
  const t = (key, fallback, parameters) => ui()?.text(key, parameters) ?? fallback;
  const h = (...args) => escapeHtml(t(...args));
  const bind = (element, key, parameters, attributes) => ui()?.bind?.(element, key, parameters, attributes) ?? element;
  const requestId = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  };
  const formatBytes = (value) => {
    const bytes = Math.max(0, Number(value) || 0);
    if (ui()) {
      const [amount, unit, decimals] = bytes < 1024 ? [bytes, "byte", 0]
        : bytes < 1024 ** 2 ? [bytes / 1024, "kilobyte", 1]
          : bytes < 1024 ** 3 ? [bytes / 1024 ** 2, "megabyte", bytes < 10 * 1024 ** 2 ? 1 : 0]
            : [bytes / 1024 ** 3, "gigabyte", 1];
      return ui().formatNumber(amount, { style: "unit", unit, minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    }
    if (bytes < 1024) return `${bytes} Б`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} КБ`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} МБ`;
    return `${(bytes / 1024 ** 3).toFixed(1)} ГБ`;
  };
  function setText(element, formatter) {
    if (ui()?.bind) bind(element, formatter);
    else element.textContent = formatter();
  }
  const progressBytes = (written, expected) => {
    const processed = formatBytes(written);
    const total = formatBytes(expected);
    return t("transfer.owner.progressBytes", `${processed} из ${total}`, { processed, total });
  };
  const dateStyle = { dateStyle: "medium", timeStyle: "short" };
  const formatDate = (value) => ui()?.formatDate(value, dateStyle)
    ?? new Intl.DateTimeFormat("ru", dateStyle).format(new Date(value));
  const ttlLabel = (value) => {
    const hours = Number(value) / 3_600_000;
    if (hours < 24) return t("time.hours", `${hours} ч`, { hours });
    const days = hours / 24;
    return t("transfer.owner.days", `${days} ${days === 1 ? "день" : days < 5 ? "дня" : "дней"}`, { count: days });
  };

  let request = null;
  let currentPath = "";
  let opener = null;
  let snapshot = null;
  let selectedTtl = null;
  let context = null;
  let revokeContext = null;
  let pollTimer = null;
  const knownShares = new Map();

  const dialog = document.createElement("dialog");
  dialog.className = "file-transfer-owner-dialog";
  dialog.setAttribute("aria-labelledby", "file-transfer-owner-title");
  dialog.setAttribute("aria-describedby", "file-transfer-owner-body");
  dialog.innerHTML = `
    <form method="dialog" class="file-transfer-owner-panel">
      <header>
        <div>
          <p class="file-transfer-owner-kicker" data-i18n="transfer.owner.kicker">${h("transfer.owner.kicker", "Внешняя передача")}</p>
          <h2 id="file-transfer-owner-title" tabindex="-1" data-i18n="transfer.owner.title">${h("transfer.owner.title", "Защищённая внешняя ссылка")}</h2>
        </div>
        <button type="submit" class="file-transfer-owner-close" value="cancel" data-i18n-aria-label="common.close" aria-label="${h("common.close", "Закрыть")}">×</button>
      </header>
      <p class="file-transfer-semantic-status" data-transfer-semantic-status role="status" aria-live="polite" aria-atomic="true"></p>
      <div id="file-transfer-owner-body" class="file-transfer-owner-body"></div>
      <footer class="file-transfer-owner-actions"></footer>
    </form>`;
  document.body.append(dialog);
  const body = dialog.querySelector(".file-transfer-owner-body");
  const actions = dialog.querySelector(".file-transfer-owner-actions");
  const semanticStatus = dialog.querySelector("[data-transfer-semantic-status]");

  const revokeDialog = document.createElement("dialog");
  revokeDialog.className = "file-transfer-revoke-dialog";
  revokeDialog.setAttribute("aria-labelledby", "file-transfer-revoke-title");
  revokeDialog.innerHTML = `
    <form method="dialog">
      <h2 id="file-transfer-revoke-title" data-i18n="transfer.owner.revokeQuestion">${h("transfer.owner.revokeQuestion", "Отозвать ссылку?")}</h2>
      <p data-i18n="transfer.owner.revokeWarning">${h("transfer.owner.revokeWarning", "Ссылка будет отозвана сразу; загрузка или скачивание по ней станут недоступны.")}</p>
      <div class="file-transfer-owner-actions">
        <button type="submit" value="cancel" data-i18n="common.cancel">${h("common.cancel", "Отмена")}</button>
        <button type="button" class="danger" data-transfer-confirm-revoke data-i18n="transfer.owner.revoke">${h("transfer.owner.revoke", "Отозвать")}</button>
      </div>
    </form>`;
  document.body.append(revokeDialog);

  const button = (key, fallback, handler, className = "") => {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = t(key, fallback);
    control.className = className;
    control.addEventListener("click", handler);
    return bind(control, key);
  };
  const setActions = (...controls) => actions.replaceChildren(...controls.filter(Boolean));
  const fileSummary = (file = snapshot?.file) => `
    <div class="file-transfer-owner-file">
      <strong title="${escapeHtml(file?.name)}">${escapeHtml(file?.name || t("transfer.owner.file", "Файл"))}</strong>
      <span>${formatBytes(file?.size)}</span>
    </div>`;
  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/gu, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
    })[char]);
  }
  function stopPolling() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
  }
  function isCurrent(owner, revision = owner?.revision) {
    return owner !== null && owner === context && dialog.open && owner.revision === revision;
  }
  function invalidate() {
    context = null;
    revokeContext = null;
    stopPolling();
    if (revokeDialog.open) revokeDialog.close();
  }
  function closeOwner() {
    invalidate();
    dialog.close();
  }
  function announceSemantic(key, fallback) {
    if (semanticStatus.textContent !== t(key, fallback)) setText(semanticStatus, () => t(key, fallback));
  }
  function showRevoke() {
    if (!isCurrent(context) || !snapshot?.share) return;
    revokeContext = { owner: context, shareId: snapshot.share.id };
    revokeDialog.querySelector("[data-transfer-confirm-revoke]").disabled = false;
    revokeDialog.showModal();
  }
  function schedulePoll() {
    stopPolling();
    const owner = context;
    const revision = owner?.revision;
    if (isCurrent(owner, revision)) pollTimer = setTimeout(() => {
      if (isCurrent(owner, revision)) void refresh({ quiet: true, owner });
    }, 1200);
  }
  function renderCreate() {
    const options = snapshot.ttlOptions || [];
    if (!options.includes(selectedTtl)) selectedTtl = options[0] ?? null;
    body.innerHTML = `${fileSummary()}
      <label class="file-transfer-owner-field"><span data-i18n="transfer.owner.expiry">${h("transfer.owner.expiry", "Срок действия")}</span>
        <select data-transfer-ttl>${options.map((ttl) => `<option value="${ttl}"${ttl === selectedTtl ? " selected" : ""}>${ttlLabel(ttl)}</option>`).join("")}</select>
      </label>
      <p class="file-transfer-owner-warning" data-i18n="transfer.owner.claimWarning">${h("transfer.owner.claimWarning", "Первый получатель, который нажмёт „Скачать“, закрепит ссылку за этим браузером. После этого другой браузер использовать ссылку не сможет.")}</p>
      <p class="file-transfer-owner-helper" data-i18n="transfer.owner.resumeHint">${h("transfer.owner.resumeHint", "Продолжение возможно только в том же браузере, пока доступен локальный защищённый ключ и не истёк срок сессии.")}</p>`;
    for (const option of body.querySelectorAll("[data-transfer-ttl] option")) {
      bind(option, () => ttlLabel(option.value));
    }
    body.querySelector("[data-transfer-ttl]")?.addEventListener("change", (event) => {
      selectedTtl = Number(event.target.value);
    });
    setActions(button("common.cancel", "Отмена", closeOwner), button("transfer.owner.create", "Создать ссылку", () => void create(), "primary"));
  }
  function renderPreparing(artifact) {
    const processed = Number(artifact?.preparedBytes) || 0;
    const total = Number(snapshot.file?.size) || Number(artifact?.size) || 0;
    const determinate = total > 0 && processed >= 0;
    body.innerHTML = `${fileSummary()}
      <section class="file-transfer-owner-state" aria-labelledby="file-transfer-owner-state-title">
        <h3 id="file-transfer-owner-state-title" data-i18n="transfer.owner.preparing">${h("transfer.owner.preparing", "Подготовка файла")}</h3>
        <p data-i18n="transfer.owner.preparingHint">${h("transfer.owner.preparingHint", "Создаём неизменяемую копию и вычисляем SHA-256.")}</p>
        <div class="file-transfer-owner-progress${determinate ? "" : " is-indeterminate"}" role="progressbar"${determinate ? ` aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${Math.min(processed, total)}"` : ""}>
          <span${determinate ? ` style="--progress:${Math.min(100, processed / total * 100)}%"` : ""}></span>
        </div>
        <p class="file-transfer-owner-helper" data-transfer-preparing-copy></p>
      </section>`;
    setText(body.querySelector("[data-transfer-preparing-copy]"), () =>
      (determinate ? `${progressBytes(processed, total)}. ` : "")
      + t("transfer.owner.preparingClose", "Можно закрыть окно: подготовка сохранится на сервере."));
    setActions(button("common.close", "Закрыть", closeOwner));
    schedulePoll();
  }
  function renderLink(share) {
    const preparing = share.state === "preparing";
    const processed = Number(share.preparedBytes) || 0;
    const total = Number(share.size) || Number(snapshot.file?.size) || 0;
    const determinate = preparing && total > 0 && Number.isFinite(Number(share.preparedBytes));
    const existing = body.querySelector("[data-transfer-link-state]");
    const sameLink = existing && body.querySelector("[data-transfer-url]")?.value === share.url;
    if (!sameLink) {
      body.innerHTML = `${fileSummary(share)}
        <section class="file-transfer-owner-state" data-transfer-link-state aria-labelledby="file-transfer-owner-state-title">
          <h3 id="file-transfer-owner-state-title" data-transfer-state-heading></h3>
          <p data-transfer-state-copy></p>
          <label class="file-transfer-owner-field"><span data-i18n="transfer.owner.link">${h("transfer.owner.link", "Внешняя ссылка")}</span>
            <input type="text" readonly value="${escapeHtml(share.url)}" data-transfer-url>
          </label>
          <p class="file-transfer-copy-status" data-transfer-copy-status aria-live="polite"></p>
          <div class="file-transfer-owner-progress" data-transfer-link-progress role="progressbar"><span></span></div>
          <p class="file-transfer-owner-helper" data-transfer-progress-copy></p>
          <dl class="file-transfer-owner-details">
            <div><dt data-i18n="transfer.owner.validUntil">${h("transfer.owner.validUntil", "Доступна до")}</dt><dd data-transfer-expiry></dd></div>
            <div><dt data-i18n="transfer.owner.size">${h("transfer.owner.size", "Размер")}</dt><dd data-transfer-size></dd></div>
            <div><dt>SHA-256</dt><dd><code data-transfer-sha></code></dd></div>
          </dl>
        </section>`;
      const owner = context;
      const copy = button("transfer.copyLink", "Копировать ссылку", async () => {
        const status = body.querySelector("[data-transfer-copy-status]");
        try {
          await navigator.clipboard.writeText(share.url);
          if (!isCurrent(owner)) return;
          status.textContent = t("transfer.linkCopied", "Ссылка скопирована");
          bind(status, "transfer.linkCopied");
        } catch {
          if (!isCurrent(owner)) return;
          body.querySelector("[data-transfer-url]")?.select();
          status.textContent = t("transfer.owner.copyFailed", "Не удалось скопировать ссылку. Поле оставлено выделенным.");
          bind(status, "transfer.owner.copyFailed");
        }
      }, "primary");
      setActions(copy, button("transfer.owner.revokeLink", "Отозвать ссылку", showRevoke, "danger"));
    }
    setText(body.querySelector("[data-transfer-state-heading]"), () => preparing
      ? t("transfer.owner.created", "Ссылка создана") : t("transfer.owner.ready", "Ссылка готова"));
    if (preparing) announceSemantic("transfer.owner.created", "Ссылка создана");
    else announceSemantic("transfer.owner.fileReady", "Файл готов к скачиванию");
    setText(body.querySelector("[data-transfer-state-copy]"), () => preparing
      ? t("transfer.owner.uploadingHint", "Файл загружается. Ссылку уже можно отправить — скачивание станет доступно после завершения загрузки.")
      : t("transfer.owner.uploadedHint", "Файл загружен. Получатель может скачать его по этой же ссылке."));
    setText(body.querySelector("[data-transfer-expiry]"), () => formatDate(share.expiresAt));
    setText(body.querySelector("[data-transfer-size]"), () => formatBytes(total));
    setText(body.querySelector("[data-transfer-sha]"), () =>
      (!preparing && share.sha256) || t("transfer.owner.calculating", "Вычисляется…"));
    const progress = body.querySelector("[data-transfer-link-progress]");
    progress.hidden = !preparing;
    progress.classList.toggle("is-indeterminate", preparing && !determinate);
    progress.removeAttribute("aria-valuemin");
    progress.removeAttribute("aria-valuemax");
    progress.removeAttribute("aria-valuenow");
    if (determinate) {
      progress.setAttribute("aria-valuemin", "0");
      progress.setAttribute("aria-valuemax", String(total));
      progress.setAttribute("aria-valuenow", String(Math.min(processed, total)));
    }
    const progressBar = progress.querySelector("span");
    if (determinate) progressBar.style.setProperty("--progress", `${Math.min(100, processed / total * 100)}%`);
    else progressBar.style.removeProperty("--progress");
    setText(body.querySelector("[data-transfer-progress-copy]"), () => preparing
      ? `${determinate ? `${progressBytes(processed, total)}. ` : ""}${t("transfer.owner.uploadClose", "Можно закрыть окно: загрузка продолжится на сервере.")}`
      : "");
    if (preparing) schedulePoll();
  }
  function renderReady(share) {
    renderLink(share);
  }
  function renderShare(share) {
    const states = () => ({
      claimed: [t("transfer.owner.claimed", "Ссылка использована"), t("transfer.owner.claimedHint", "Защищённая загрузка закреплена за браузером получателя.")],
      downloading: [t("transfer.owner.transferring", "Файл передаётся"), progressBytes(share.bytesServed, share.size)],
      completed: [t("transfer.owner.transferred", "Передача завершена"), t("transfer.owner.transferredHint", "Сервер передал файл целиком. Это не подтверждает, что файл сохранён получателем.")],
      expired: [t("transfer.expired", "Срок ссылки истёк"), t("transfer.expiredDetail", "Ссылка больше недоступна.")],
      revoked: [t("transfer.revoked", "Ссылка отозвана"), t("transfer.revokedDetail", "Передача по этой ссылке прекращена.")],
      failed: [t("transfer.preparationFailed", "Не удалось подготовить файл"), t("transfer.unpublished", "Файл не был опубликован. Скачивание по этой ссылке недоступно.")],
      cancelled: [t("transfer.cancelled", "Загрузка отменена"), t("transfer.unpublished", "Файл не был опубликован. Скачивание по этой ссылке недоступно.")],
      ambiguous_terminal: [t("transfer.owner.ambiguous", "Ошибка передачи"), t("transfer.owner.ambiguousHint", "Результат передачи неоднозначен. Ссылка закрыта без возможности возобновления.")],
      revoking: [t("transfer.owner.revoking", "Отзываем ссылку"), t("transfer.owner.revokingHint", "Новые блоки больше не будут разрешены.")],
      expiring: [t("transfer.owner.expiring", "Срок истёк"), t("transfer.owner.expiringHint", "Ссылка закрывается.")],
    });
    const text = () => states()[share.state] ?? [t("transfer.owner.status", "Статус ссылки"),
      t("transfer.owner.gettingStatus", "Получаем актуальное состояние.")];
    const progress = share.state === "downloading" ? `
      <div class="file-transfer-owner-progress" role="progressbar" aria-valuemin="0" aria-valuemax="${share.size}" aria-valuenow="${share.bytesServed}">
        <span style="--progress:${Math.min(100, share.bytesServed / share.size * 100)}%"></span>
      </div>` : "";
    const claimed = share.claimedAt ? '<p class="file-transfer-owner-helper" data-transfer-claimed></p>' : "";
    body.innerHTML = `${fileSummary(share)}
      <section class="file-transfer-owner-state" aria-labelledby="file-transfer-owner-state-title">
        <h3 id="file-transfer-owner-state-title" data-transfer-share-heading></h3>
        <p data-transfer-share-copy></p>${progress}${claimed}
      </section>`;
    setText(body.querySelector("[data-transfer-share-heading]"), () => text()[0]);
    setText(body.querySelector("[data-transfer-share-copy]"), () => text()[1]);
    if (share.claimedAt) {
      setText(body.querySelector("[data-transfer-claimed]"), () => {
        const date = formatDate(share.claimedAt);
        return t("transfer.owner.started", `Начало: ${date}`, { date });
      });
    }
    const terminal = ["completed", "expired", "revoked", "failed", "cancelled", "ambiguous_terminal"].includes(share.state);
    setActions(
      terminal ? button("transfer.owner.newLink", "Создать новую ссылку", renderCreate, "primary") : null,
      ["claimed", "downloading"].includes(share.state) ? button("transfer.owner.revokeLink", "Отозвать ссылку", showRevoke, "danger") : null,
      button("common.close", "Закрыть", closeOwner),
    );
    if (["claimed", "downloading", "revoking", "expiring"].includes(share.state)) schedulePoll();
  }
  function renderUnknown() {
    body.innerHTML = `${fileSummary(snapshot?.file)}<section role="alert" class="file-transfer-owner-state file-transfer-owner-error" aria-labelledby="file-transfer-owner-state-title">
      <h3 id="file-transfer-owner-state-title" data-i18n="transfer.owner.statusFailed">${h("transfer.owner.statusFailed", "Не удалось получить актуальный статус")}</h3>
      <p data-i18n="transfer.owner.statusFailedHint">${h("transfer.owner.statusFailedHint", "Не создавайте новую ссылку, пока статус не обновится.")}</p>
    </section>`;
    setActions(button("transfer.owner.refreshStatus", "Обновить статус", () => void refresh(), "primary"), button("common.close", "Закрыть", closeOwner));
  }
  function render() {
    stopPolling();
    const { artifact, share } = snapshot;
    if (["preparing", "ready"].includes(share?.state) && share.url) renderReady(share);
    else if (share) renderShare(share);
    else if (["preparing", "publishing"].includes(artifact?.state)) renderPreparing(artifact);
    else renderCreate();
  }
  async function refresh({ quiet = false, owner = context } = {}) {
    if (!isCurrent(owner)) return;
    const revision = ++owner.revision;
    try {
      const latest = await owner.request("status", { path: owner.path });
      if (!isCurrent(owner, revision)) return;
      knownShares.set(owner.path, Boolean(latest.share));
      const intent = owner.pendingCreate;
      if (intent && !latest.artifact && !latest.share) owner.pendingCreate = null;
      if (intent && latest.artifact && !latest.share) {
        if (intent.artifactId && intent.artifactId !== latest.artifact.id) {
          renderUnknown();
          return;
        }
        intent.artifactId = latest.artifact.id;
        const created = await owner.request("create", {
          path: owner.path, artifactId: intent.artifactId, requestId: intent.requestId, ttlMs: intent.ttlMs,
        });
        if (!isCurrent(owner, revision) || owner.pendingCreate !== intent) return;
        owner.pendingCreate = null;
        latest.share = created.share;
      }
      if (latest.share) owner.pendingCreate = null;
      snapshot = latest;
      knownShares.set(owner.path, Boolean(snapshot.share));
      render();
    } catch {
      if (isCurrent(owner, revision) && (!quiet || dialog.open)) renderUnknown();
    }
  }
  async function create() {
    const owner = context;
    if (!isCurrent(owner) || !selectedTtl) return;
    const revision = ++owner.revision;
    stopPolling();
    setActions();
    const intent = owner.pendingCreate ?? {
      requestId: requestId(), prepareRequestId: requestId(), ttlMs: selectedTtl, artifactId: null,
    };
    owner.pendingCreate = intent;
    try {
      const prepared = await owner.request("prepare", { path: owner.path, requestId: intent.prepareRequestId });
      if (!isCurrent(owner, revision) || owner.pendingCreate !== intent) return;
      intent.artifactId = prepared.artifact.id;
      snapshot.artifact = prepared.artifact;
      const created = await owner.request("create", {
        path: owner.path, artifactId: intent.artifactId, requestId: intent.requestId, ttlMs: intent.ttlMs,
      });
      if (!isCurrent(owner, revision) || owner.pendingCreate !== intent) return;
      owner.pendingCreate = null;
      snapshot.share = created.share;
      knownShares.set(owner.path, Boolean(snapshot.share));
      render();
    } catch {
      if (isCurrent(owner, revision)) await refresh({ owner });
    }
  }
  async function revoke() {
    const confirmation = revokeContext;
    const owner = confirmation?.owner;
    if (!isCurrent(owner) || !confirmation.shareId) return;
    const revision = ++owner.revision;
    stopPolling();
    const control = revokeDialog.querySelector("[data-transfer-confirm-revoke]");
    control.disabled = true;
    try {
      await owner.request("revoke", { shareId: confirmation.shareId });
      if (!isCurrent(owner, revision) || revokeContext !== confirmation) return;
      revokeDialog.close();
      revokeContext = null;
      await refresh({ owner });
    } catch {
      if (!isCurrent(owner, revision) || revokeContext !== confirmation) return;
      revokeDialog.close();
      revokeContext = null;
      renderUnknown();
    } finally {
      if (revokeContext === confirmation) control.disabled = false;
    }
  }
  revokeDialog.querySelector("[data-transfer-confirm-revoke]").addEventListener("click", () => void revoke());
  dialog.addEventListener("close", () => {
    // A close event queued by the previous opening must not invalidate a new one.
    if (dialog.open) return;
    invalidate();
    opener?.focus?.({ preventScroll: true });
    opener = null;
  });
  dialog.querySelector("form").addEventListener("submit", invalidate);
  dialog.addEventListener("cancel", invalidate);

  window.AgentHubFileTransferOwner = Object.freeze({
    configure(handler) { request = handler; },
    actionLabel(path) {
      return knownShares.get(String(path)) === true ? t("transfer.owner.externalMore", "Внешняя ссылка…") : t("ui.createExternalLink", "Создать внешнюю ссылку…");
    },
    async probe(path) {
      const target = String(path ?? "").trim();
      if (!request || !target) return t("ui.createExternalLink", "Создать внешнюю ссылку…");
      try {
        const value = await request("status", { path: target });
        knownShares.set(target, Boolean(value.share));
      } catch { /* Unknown status must not imply that a new link is safe. */ }
      return knownShares.get(target) === true ? t("transfer.owner.externalMore", "Внешняя ссылка…") : t("ui.createExternalLink", "Создать внешнюю ссылку…");
    },
    async open({ path, trigger }) {
      if (!request || !String(path ?? "").trim()) return;
      currentPath = String(path).trim();
      invalidate();
      const owner = { path: currentPath, request, revision: 0, pendingCreate: null };
      context = owner;
      bind(semanticStatus, null);
      semanticStatus.textContent = "";
      opener = trigger instanceof HTMLElement ? trigger : document.activeElement;
      snapshot = { file: { name: currentPath.split(/[\\/]/u).at(-1) || t("transfer.owner.file", "Файл"), size: 0 }, artifact: null, share: null, ttlOptions: [] };
      body.innerHTML = `${fileSummary(snapshot.file)}<p role="status" data-i18n="transfer.owner.statusLoading">${h("transfer.owner.statusLoading", "Получаем актуальный статус…")}</p>`;
      setActions(button("common.cancel", "Отмена", closeOwner));
      dialog.showModal();
      dialog.querySelector("h2")?.focus?.();
      await refresh({ owner });
    },
  });
})();
