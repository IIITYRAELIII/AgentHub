(() => {
  "use strict";

  const RANGE_SEQUENCE = Object.freeze(["today", "24h", "7d", "15d", "30d", "all"]);
  const RANGE_SET = new Set(RANGE_SEQUENCE);
  const RANGE_STORAGE_KEY = "agent-hub:journal-account-range:v1";
  const DEVICES_STORAGE_KEY = "agent-hub:journal-account-devices:v1";
  const AMOUNT_PATTERN = /^(.*?)\s+([GMk]?(?:ПТЭ|cr))$/u;
  const PANEL_SELECTOR = "[data-work-log-account-panel]";

  function availableRanges(available) {
    const list = [...(Array.isArray(available) ? available : RANGE_SEQUENCE)]
      .map((value) => String(value ?? ""))
      .filter((value) => RANGE_SET.has(value));
    return list.length ? list : [...RANGE_SEQUENCE];
  }

  function normalizeRange(value, available) {
    const list = availableRanges(available);
    const candidate = String(value ?? "");
    return list.includes(candidate) ? candidate : list[0];
  }

  function storedRange(storage, available) {
    try {
      return normalizeRange(storage?.getItem(RANGE_STORAGE_KEY), available);
    } catch {
      return normalizeRange("", available);
    }
  }

  function persistRange(storage, value, available) {
    const range = normalizeRange(value, available);
    try {
      storage?.setItem(RANGE_STORAGE_KEY, range);
    } catch {
      // Выбранный период останется активным до закрытия WebView.
    }
    return range;
  }

  function normalizeAccountKeys(value) {
    return [...new Set((Array.isArray(value) ? value : [])
      .map((key) => String(key ?? ""))
      .filter(Boolean))];
  }

  function storedExpandedAccounts(storage) {
    try {
      const raw = storage?.getItem(DEVICES_STORAGE_KEY);
      return normalizeAccountKeys(raw ? JSON.parse(raw) : []);
    } catch {
      return [];
    }
  }

  function persistExpandedAccounts(storage, keys) {
    const list = normalizeAccountKeys(keys);
    try {
      storage?.setItem(DEVICES_STORAGE_KEY, JSON.stringify(list));
    } catch {
      // Раскрытые аккаунты останутся раскрытыми до закрытия WebView.
    }
    return list;
  }

  function toggleExpandedAccount(current, accountKey) {
    const key = String(accountKey ?? "");
    const list = normalizeAccountKeys(current);
    if (!key) return list;
    return list.includes(key) ? list.filter((value) => value !== key) : [...list, key];
  }

  function allAccountsExpanded(current, accountKeys) {
    const keys = normalizeAccountKeys(accountKeys);
    const list = normalizeAccountKeys(current);
    return keys.length > 0 && keys.every((key) => list.includes(key));
  }

  /* Кнопка в шапке — один переключатель: пока раскрыт не каждый аккаунт
     периода, она раскрывает все, и только после этого сворачивает. */
  function toggleAllAccounts(current, accountKeys) {
    const keys = normalizeAccountKeys(accountKeys);
    const list = normalizeAccountKeys(current);
    if (allAccountsExpanded(list, keys)) return list.filter((key) => !keys.includes(key));
    return normalizeAccountKeys([...list, ...keys]);
  }

  const periodKeys = Object.freeze({
    today: "journal.accounts.today",
    "24h": "journal.accounts.lastDay",
    "7d": "journal.accounts.lastWeek",
    "15d": "journal.accounts.lastFortnight",
    "30d": "journal.accounts.lastMonth",
    all: "statistics.limits.allTime",
  });
  const accountCaptionSelectors = Object.freeze({
    "[data-work-log-account-panel-caption]": "journal.accounts.caption",
    "[data-work-log-account-panel-note]": "journal.accounts.evidenceNote",
    "[data-work-log-account-column=provider]": "journal.accounts.provider",
    "[data-work-log-account-column=share]": "journal.accounts.share",
    "[data-work-log-account-column=turns]": "journal.metricTurns",
    "[data-work-log-account-column=credits]": "journal.metricCredits",
    "[data-work-log-account-empty]": "journal.accounts.empty",
    "[data-account-label-unknown]": "journal.accounts.unknownAccount",
    "[data-account-total-label]": "journal.turnList.total",
  });

  function bindAccountPanelLabels(panel) {
    const language = window.AgentHubInterfaceLanguage;
    for (const [selector, key] of Object.entries(accountCaptionSelectors)) {
      for (const element of panel.querySelectorAll(selector)) language.bind(element, key);
    }
    for (const element of panel.querySelectorAll("[data-work-log-account-period-title], [data-work-log-account-period-headline-title], [data-work-log-account-column=account]")) {
      const key = periodKeys[element.closest("[data-account-range]")?.dataset.accountRange];
      if (!key) continue;
      if (element.dataset.workLogAccountColumn === "account") {
        language.bind(element, () => language.text("journal.accounts.column", {
          period: language.text(key).toLocaleLowerCase(language.language()),
        }));
      } else {
        language.bind(element, key);
      }
    }
    for (const [attribute, key] of [
      ["data-account-total-count", "journal.accounts.accounts"],
      ["data-account-compact-turns", "journal.turnList.compactCount"],
      ["data-account-device-count", "journal.accounts.devices"],
    ]) {
      for (const element of panel.querySelectorAll(`[${attribute}]`)) {
        const count = Number(element.getAttribute(attribute));
        if (Number.isSafeInteger(count) && count >= 0) language.bind(element, key, { count });
      }
    }
    for (const element of panel.querySelectorAll("[data-account-idle-count]")) {
      const original = element.dataset.accountIdleCopy ?? element.textContent;
      element.dataset.accountIdleCopy = original;
      const idle = Number(element.dataset.accountIdleCount);
      const unpriced = Number(element.dataset.accountUnpricedCount);
      language.bind(element, () => language.language() === "ru" ? original : [
        idle > 0 ? language.text("journal.accounts.idle", { count: language.formatNumber(idle) }) : "",
        unpriced > 0 ? language.text("journal.accounts.unpriced", { count: language.formatNumber(unpriced) }) : "",
      ].filter(Boolean).join(" · "));
    }
    for (const element of panel.querySelectorAll("[data-account-quality-copy]")) {
      let parts;
      try { parts = JSON.parse(element.dataset.accountQualityCopy); } catch { continue; }
      if (!Array.isArray(parts)) continue;
      language.bind(element, () => parts.map(([key, count]) => language.text("journal.accounts." + key, { count })).join(" · "));
    }
  }

  function devicesToggleLabel(current, accountKeys) {
    const expanded = allAccountsExpanded(current, accountKeys);
    return window.AgentHubInterfaceLanguage?.text(expanded ? "journal.turnList.hideDevices" : "journal.turnList.showDevices")
      ?? (expanded ? "Свернуть устройства" : "Показать устройства");
  }

  /* Панель живёт в разметке журнала, но монтируется на страницу Статистики
     переносом узла, поэтому между рендерами в журнале её нет. Если она там
     всё-таки есть — это только что пришедшая проекция, и она новее уже
     смонтированной. Обратный порядок опроса сохранял бы смонтированную копию и
     терял обновление расхода после каждой синхронизации, поэтому сам порядок
     живёт здесь, а не в месте вызова. */
  function freshAccountPanelSource(journalRoot, mountedRoot) {
    return journalRoot?.querySelector(`:scope > ${PANEL_SELECTOR}`)
      ?? mountedRoot?.querySelector(PANEL_SELECTOR)
      ?? null;
  }

  /* Плитка периода показывает число крупно, а единицу — мелко, поэтому
     форматированный расход разбирается на два самостоятельных фрагмента.
     Валютные единицы идут префиксом и остаются одним числом. */
  function splitUsageAmount(text) {
    const value = String(text ?? "").trim();
    const match = AMOUNT_PATTERN.exec(value);
    return match ? { amount: match[1], unit: match[2] } : { amount: value, unit: "" };
  }

  window.AgentHubJournalAccountPanel = Object.freeze({
    DEVICES_STORAGE_KEY,
    PANEL_SELECTOR,
    RANGE_SEQUENCE,
    RANGE_STORAGE_KEY,
    allAccountsExpanded,
    bindAccountPanelLabels,
    devicesToggleLabel,
    freshAccountPanelSource,
    normalizeRange,
    persistExpandedAccounts,
    persistRange,
    splitUsageAmount,
    storedExpandedAccounts,
    storedRange,
    toggleAllAccounts,
    toggleExpandedAccount,
  });
})();
