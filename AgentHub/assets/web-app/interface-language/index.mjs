import language0 from "./ru.json" with { type: "json" };
import language1 from "./en.json" with { type: "json" };
import language2 from "./es.json" with { type: "json" };
import language3 from "./fr.json" with { type: "json" };
import language4 from "./de.json" with { type: "json" };
import language5 from "./zh-Hans.json" with { type: "json" };
import { createInterfaceLocalization } from "./runtime.mjs";

export const interfaceDictionaries = Object.freeze({ "ru": language0, "en": language1, "es": language2, "fr": language3, "de": language4, "zh-Hans": language5 });
export const interfaceLocalization = createInterfaceLocalization(interfaceDictionaries);
