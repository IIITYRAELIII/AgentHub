export function createInterfaceLocalization(dictionaries) {
  const languageNames = Object.freeze({
    ru: "Русский",
    en: "English",
    es: "Español",
    fr: "Français",
    de: "Deutsch",
    "zh-Hans": "简体中文",
  });
  const languages = Object.freeze(Object.keys(languageNames));
  const translators = new Map();
  const isPreference = value => value === "system" || languages.includes(value);
  const preference = value => isPreference(value) ? value : "ru";
  const automaticLocale = value => {
    try {
      const language = new Intl.Locale(value);
      if (language.language === "zh") {
        const simplified = language.script ? language.script === "Hans"
          : !language.region || ["CN", "SG", "MY"].includes(language.region);
        return simplified ? "zh-Hans" : "en";
      }
      return Object.hasOwn(languageNames, language.language) ? language.language : "en";
    } catch {
      return "en";
    }
  };

  function localeFor(setting, systemLocale) {
    return setting === "system" ? automaticLocale(systemLocale) : preference(setting);
  }

  function forLocale(locale) {
    const language = automaticLocale(locale);
    if (translators.has(language)) return translators.get(language);
    const dictionary = dictionaries[language];
    const english = dictionaries.en;
    const plurals = new Intl.PluralRules(language);
    const number = new Intl.NumberFormat(language);
    const dates = new Map();
    const translator = Object.freeze({
      language,
      text(key, parameters = {}) {
        const entry = Object.hasOwn(dictionary, key) ? dictionary[key] : english[key];
        if (typeof entry !== "string" && (!entry || !Object.hasOwn(entry, "other"))) return key;
        const template = typeof entry === "string" ? entry : entry[plurals.select(parameters.count)] ?? entry.other;
        return template.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/gu, (token, name) => {
          if (!Object.hasOwn(parameters, name)) return token;
          const value = parameters[name];
          return typeof value === "number" ? number.format(value) : String(value ?? "");
        });
      },
      formatNumber(value, options) {
        return options ? new Intl.NumberFormat(language, options).format(value) : number.format(value);
      },
      formatDate(value, options) {
        const date = new Date(value);
        if (!Number.isFinite(date.getTime())) return "—";
        const key = JSON.stringify(options ?? {});
        if (!dates.has(key)) dates.set(key, new Intl.DateTimeFormat(language, options));
        return dates.get(key).format(date);
      },
    });
    translators.set(language, translator);
    return translator;
  }

  return Object.freeze({ languages, languageNames, isPreference, preference, localeFor, forLocale });
}
