"use strict";

(() => {
  const localization = window.AgentHubInterfaceLocalization;
  const root = document.documentElement;
  const select = document.querySelector("[data-interface-language]");
  let confirmed = null;
  let saving = false;
  let translator = localization.forLocale(root.lang);
  const bindings = new WeakMap();

  function paintBinding(element) {
    for (const [attribute, { key, parameters }] of bindings.get(element) ?? []) {
      const value = typeof key === "function" ? key() : translator.text(key, parameters);
      if (attribute === "textContent") element.textContent = value;
      else element.setAttribute(attribute, value);
    }
  }

  function bind(element, key, parameters, attributes = ["textContent"]) {
    if (!bindings.has(element)) bindings.set(element, new Map());
    const labels = bindings.get(element);
    for (const attribute of attributes) {
      if (key) labels.set(attribute, { key, parameters });
      else labels.delete(attribute);
    }
    element.toggleAttribute("data-i18n-bound", labels.size > 0);
    if (key) paintBinding(element);
    return element;
  }

  function paint() {
    root.lang = translator.language;
    for (const element of document.querySelectorAll("[data-i18n]")) {
      element.textContent = translator.text(element.dataset.i18n);
    }
    for (const [marker, attribute] of [["aria-label", "aria-label"], ["title", "title"], ["placeholder", "placeholder"]]) {
      for (const element of document.querySelectorAll(`[data-i18n-${marker}]`)) {
        element.setAttribute(attribute, translator.text(element.getAttribute(`data-i18n-${marker}`)));
      }
    }
    for (const element of document.querySelectorAll("[data-i18n-bound]")) paintBinding(element);
    root.style.setProperty("--i18n-no-telemetry", JSON.stringify(translator.text("chat.telemetry.noDetails")));
    root.style.setProperty("--i18n-saving", JSON.stringify(" · " + translator.text("common.saving")));
    root.style.setProperty("--i18n-unconfirmed", JSON.stringify(" · " + translator.text("common.resultUnconfirmed")));
    for (const key of ["journal.updating","journal.loadingTurns","journal.turnAbbr","journal.metricTurns","journal.metricCredits","journal.metricDuration","journal.metricGaps","settings.title"]) {
      root.style.setProperty("--i18n-" + key.replace(".", "-"), JSON.stringify(translator.text(key)));
    }
  }

  select.replaceChildren(...["system", ...localization.languages].map(value => {
    const option = document.createElement("option");
    option.value = value;
    if (value === "system") option.dataset.i18n = "settings.interfaceLanguageSystem";
    else {
      option.textContent = localization.languageNames[value];
      option.lang = value;
    }
    return option;
  }));
  paint();
  for (const element of document.querySelectorAll("[data-i18n-initial]")) {
    element.textContent = translator.text(element.dataset.i18nInitial, { count: 0 });
  }
  select.selectedIndex = -1;
  select.disabled = true;

  window.AgentHubInterfaceLanguage = Object.freeze({
    bind,
    text: (key, parameters) => translator.text(key, parameters),
    activityText: value => translator.activityText(value),
    formatDate: (value, options) => translator.formatDate(value, options),
    formatNumber: (value, options) => translator.formatNumber(value, options),
    language: () => translator.language,
    confirmedLanguage: () => confirmed?.language ?? null,
    accept(setting) {
      if (!localization.isPreference(setting?.value) || !localization.languages.includes(setting.language)
          || !Number.isSafeInteger(setting.revision) || setting.revision < 0
          || (confirmed && setting.revision < confirmed.revision)) return;
      const previousLanguage = confirmed?.language;
      const languageChanged = translator.language !== setting.language;
      confirmed = setting;
      select.value = confirmed.value;
      select.disabled = saving;
      if (languageChanged) {
        translator = localization.forLocale(confirmed.language);
        paint();
      }
      if (previousLanguage !== confirmed.language) {
        window.dispatchEvent(new CustomEvent("agenthub:interface-language-confirmed", { detail: confirmed.language }));
      }
    },
  });

  select.addEventListener("change", () => {
    const requested = select.value;
    if (!confirmed || saving || requested === confirmed.value) return;
    saving = true;
    select.value = confirmed.value;
    select.disabled = true;
    window.dispatchEvent(new CustomEvent("agenthub:interface-language-request", {
      detail: {
        value: requested,
        settled() {
          saving = false;
          select.value = confirmed.value;
          select.disabled = false;
        },
      },
    }));
  });
})();
