(() => {
  "use strict";

  // Disposable projections of the existing account/series owners. Keep the
  // unrounded value for ordering; no data reads or polling belong here.
  function knownRemaining(value) {
    if (typeof value !== "number" && typeof value !== "string") return null;
    if (typeof value === "string" && !value.trim()) return null;
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 && number <= 100 ? number : null;
  }

  function normalizeCurrentLimits(series, apiLimit) {
    const items = (series ?? []).map((item, index) => {
      const id = String(item.id ?? "");
      const name = String(item.name ?? "").toLowerCase();
      const provider = id.toLowerCase().startsWith("claude:") || name === "claude"
        ? "claude" : name === "spark" ? "spark" : "codex";
      const label = item.windowLabel ? `${item.label} · ${item.windowLabel}` : item.label;
      return {
        id: id || `${provider}:${index}`, provider,
        label, headerLabel: provider === "claude" && !/^claude\b/iu.test(label) ? `Claude · ${label}` : label,
        remaining: knownRemaining(item.point?.remainingPercent), point: item.point,
      };
    });
    if (apiLimit) items.push({ ...apiLimit, id: "opencode:openai", remaining: knownRemaining(apiLimit.remaining) });
    return items;
  }

  function sortCurrentLimits(items) {
    return items.map((item, index) => ({ item, index })).sort((a, b) => {
      if (a.item.remaining === null) return b.item.remaining === null ? a.index - b.index : 1;
      if (b.item.remaining === null) return -1;
      return a.item.remaining - b.item.remaining || a.index - b.index;
    }).map(({ item }) => item);
  }

  function headerCandidates(items) {
    const providers = new Set();
    return sortCurrentLimits(items).filter((item) => {
      if (item.remaining === null || providers.has(item.provider)) return false;
      providers.add(item.provider);
      return true;
    }).slice(0, 3);
  }

  function partitionCurrentLimits(items, shown) {
    const header = shown ? headerCandidates(items) : [];
    return { header, settings: sortCurrentLimits(items) };
  }

  function headerFits({ theme, surface, viewportWidth, availableWidth, requiredWidth, sameRow = true }) {
    return theme === "orange" && surface === "desktop" && viewportWidth >= 1440
      && sameRow && requiredWidth > 0 && Number.isFinite(availableWidth)
      && availableWidth >= requiredWidth + 2;
  }

  function createController({ root, header, slots, el, formatResetCountdown, getState,
    view = globalThis.window, measure = measureHeader }) {
    let items = [], message = "", headerKey = "", settingsKey = "", ready = false;
    const t = (key, fallback, parameters) =>
      view?.AgentHubInterfaceLanguage?.text(key, parameters) ?? fallback;

    function renderLimit({ provider, label, headerLabel = label, remaining, point, status = "" }, compact = false, meter = false) {
      const hasRemaining = Number.isFinite(remaining);
      const progress = hasRemaining ? Math.max(0, Math.min(100, remaining)) : 0;
      const countdown = formatResetCountdown(point);
      const reset = countdown ? t("statistics.limits.resetSuffix", `; сброс: ${countdown}`, { countdown }) : "";
      const count = Math.round(remaining);
      const remainingLabel = t("statistics.limits.remaining", `Осталось ${count} процентов`, { count });
      const ring = el("span", { class: "current-limit-ring" }, [
        el("span", { class: "current-limit-ring-value", text: hasRemaining ? `${Math.round(remaining)}%` : "—" }),
      ]);
      ring.style.setProperty("--current-limit-progress", `${progress}%`);
      if (compact) {
        const name = t("statistics.limits.remainingTitle", `${headerLabel}: осталось ${count}%${reset}`,
          { name: headerLabel, count, reset });
        ring.setAttribute("aria-hidden", "true");
        return el("span", { class: "current-limit header-current-limit", "data-current-limit-provider": provider,
          role: "meter", "aria-label": headerLabel, "aria-valuemin": "0", "aria-valuemax": "100",
          "aria-valuenow": remaining, "aria-valuetext": remainingLabel, title: name }, [
          ring, el("span", { class: "header-current-limit-name", text: headerLabel, "aria-hidden": "true" }),
        ]);
      }
      const bar = el("span", { class: "current-limit-bar" }, [el("span", { class: "current-limit-bar-fill" })]);
      bar.style.setProperty("--current-limit-progress", `${progress}%`);
      return el("span", { class: "current-limit", "data-current-limit-provider": provider,
        role: meter ? (hasRemaining ? "meter" : "group") : null, "aria-label": meter ? headerLabel : null,
        "aria-valuemin": meter && hasRemaining ? 0 : null, "aria-valuemax": meter && hasRemaining ? 100 : null,
        "aria-valuenow": meter && hasRemaining ? remaining : null,
        "aria-valuetext": meter && hasRemaining ? remainingLabel + reset : null,
      }, [
        ring, el("span", { class: "current-limit-copy" }, [
          el("span", { class: "current-limit-primary" }, [
            el("span", { class: "current-limit-name", text: label }),
            el("strong", { class: "current-limit-value", text: hasRemaining ? `${remaining.toFixed(1)}%` : "—" }),
          ]), bar,
          status ? el("span", { class: "current-limit-status", text: status }) : null,
          countdown ? el("span", { class: "current-limit-reset", text: countdown }) : null,
        ]),
      ]);
    }

    function fill(slot, values, emptyMessage = message) {
      const settings = slot.dataset.currentLimits === "settings";
      slot.replaceChildren(...(emptyMessage ? [el("span", { class: "current-limits-empty", role: settings ? "status" : null, text: emptyMessage })] : []),
        ...values.map((item) => renderLimit(item, false, settings)));
    }

    function syncLayout() {
      const candidates = ready ? headerCandidates(items) : [];
      if (header) {
        const nextKey = JSON.stringify(candidates);
        if (headerKey !== nextKey) {
          header.replaceChildren(...candidates.map((item) => renderLimit(item, true)));
          headerKey = nextKey;
        }
      }
      const shown = Boolean(header && candidates.length && headerFits(measure({ root, header, view })));
      if (header) {
        header.hidden = !shown;
        header.toggleAttribute("data-active", shown);
      }
      // Mirror the single measured decision for CSS outside the header subtree.
      root.toggleAttribute("data-header-current-limits-active", shown);
      const partition = partitionCurrentLimits(items, shown);
      const nextSettingsKey = JSON.stringify([partition.settings, message, shown]);
      if (settingsKey !== nextSettingsKey) {
        for (const slot of slots) {
          if (slot.dataset.currentLimits !== "settings") continue;
          fill(slot, partition.settings);
        }
        settingsKey = nextSettingsKey;
      }
      return partition;
    }

    function render({ status, series, apiLimit } = getState()) {
      const loading = status === "loading" || status === "idle";
      ready = !loading && status !== "error";
      items = normalizeCurrentLimits(loading ? [] : series, apiLimit);
      message = loading ? t("common.loading", "Загрузка…") : series.length ? ""
        : status === "error" ? t("statistics.limits.unavailable", "Лимиты недоступны")
          : t("statistics.limits.noData", "Нет данных");
      for (const slot of slots) {
        if (slot.dataset.currentLimits !== "settings") fill(slot, items);
      }
      // A data update can change the reset countdown without changing raw items.
      headerKey = "";
      settingsKey = "";
      return syncLayout();
    }

    const resize = typeof view?.ResizeObserver === "function" ? new view.ResizeObserver(syncLayout) : null;
    if (header) {
      const shell = header.closest(".app-header-inner");
      for (const node of [shell, ...(shell?.children ?? []), header.parentElement,
        ...(header.parentElement?.children ?? [])]) {
        if (node) resize?.observe(node);
      }
    }
    const attributes = typeof view?.MutationObserver === "function" ? new view.MutationObserver(syncLayout) : null;
    attributes?.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-surface", "data-view"] });
    view?.addEventListener?.("resize", syncLayout);
    const fonts = root.ownerDocument?.fonts;
    fonts?.addEventListener?.("loadingdone", syncLayout);
    return { render, syncLayout, dispose() {
      resize?.disconnect(); attributes?.disconnect();
      view?.removeEventListener?.("resize", syncLayout);
      fonts?.removeEventListener?.("loadingdone", syncLayout);
      root.toggleAttribute("data-header-current-limits-active", false);
      if (header) { header.hidden = true; header.toggleAttribute("data-active", false); }
      for (const slot of slots) {
        if (slot.dataset.currentLimits === "settings") fill(slot, sortCurrentLimits(items));
      }
    } };
  }

  function measureHeader({ root, header, view }) {
    const shell = header.closest(".app-header-inner");
    const toolbar = header.parentElement;
    const settings = toolbar?.querySelector(".view-settings");
    const viewportWidth = root.clientWidth;
    const base = { theme: root.dataset.theme, surface: root.dataset.surface, viewportWidth,
      availableWidth: 0, requiredWidth: 0, sameRow: false };
    if (!shell || !settings || base.theme !== "orange" || base.surface !== "desktop" || viewportWidth < 1440) return base;
    const shellRect = shell.getBoundingClientRect();
    const settingsRect = settings.getBoundingClientRect();
    const toolbarRect = toolbar.getBoundingClientRect();
    if (!shellRect.width || !settingsRect.width) return base;
    const gap = Number.parseFloat(view.getComputedStyle(toolbar).columnGap) || 0;
    const preceding = [...toolbar.children].filter((node) => node !== header && node !== settings
      && (node.compareDocumentPosition(settings) & 4)).map((node) => node.getBoundingClientRect()).filter((rect) => rect.width);
    const left = Math.max(toolbarRect.left, ...preceding.map((rect) => rect.right + gap));
    // Measure the same passive nodes out of flow; no clone, data read or focus change.
    const hidden = header.hidden;
    const previousStyle = header.style.cssText;
    header.style.cssText += ";position:absolute;visibility:hidden;display:flex;width:max-content";
    header.hidden = false;
    const requiredWidth = header.getBoundingClientRect().width;
    header.style.cssText = previousStyle;
    header.hidden = hidden;
    return { ...base, requiredWidth, availableWidth: settingsRect.left - gap - left,
      sameRow: toolbarRect.top < shellRect.bottom && toolbarRect.bottom <= shellRect.bottom + 1
        && [...shell.children].filter((node) => node !== toolbar).every((node) => {
          const rect = node.getBoundingClientRect();
          return !rect.width || (rect.right <= toolbarRect.left && rect.bottom > toolbarRect.top);
        }) };
  }

  globalThis.AgentHubCurrentLimits = Object.freeze({ knownRemaining, normalizeCurrentLimits,
    sortCurrentLimits, headerCandidates, partitionCurrentLimits, headerFits, measureHeader, createController });
})();
