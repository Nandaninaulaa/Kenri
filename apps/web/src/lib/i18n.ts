import bn from "../i18n/bn.json" with { type: "json" };
import en from "../i18n/en.json" with { type: "json" };
import es from "../i18n/es.json" with { type: "json" };
import hi from "../i18n/hi.json" with { type: "json" };
import ta from "../i18n/ta.json" with { type: "json" };

export const SUPPORTED_LOCALES = ["en", "hi", "bn", "ta", "es"] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];
export type TextDirection = "ltr" | "rtl";

export interface LocaleMetadata {
  code: Locale;
  name: string;
  nativeName: string;
  dir: TextDirection;
}

export interface TranslationDictionary {
  [key: string]: string | TranslationDictionary;
}

export const DEFAULT_LOCALE: Locale = "en";
export const LOCALE_STORAGE_KEY = "kenri:locale";

export const LOCALE_METADATA: Record<Locale, LocaleMetadata> = {
  en: { code: "en", name: "English", nativeName: "English", dir: "ltr" },
  hi: { code: "hi", name: "Hindi", nativeName: "हिन्दी", dir: "ltr" },
  bn: { code: "bn", name: "Bengali", nativeName: "বাংলা", dir: "ltr" },
  ta: { code: "ta", name: "Tamil", nativeName: "தமிழ்", dir: "ltr" },
  es: { code: "es", name: "Spanish", nativeName: "Español", dir: "ltr" },
};

export const RTL_LOCALES: ReadonlySet<string> = new Set([
  "ar",
  "dv",
  "fa",
  "he",
  "ku",
  "ps",
  "sd",
  "ug",
  "ur",
  "yi",
]);

export const LOCALE_DICTIONARIES: Record<Locale, TranslationDictionary> = {
  en,
  hi,
  bn,
  ta,
  es,
};

export function isSupportedLocale(value: unknown): value is Locale {
  return (
    typeof value === "string" &&
    (SUPPORTED_LOCALES as readonly string[]).includes(value)
  );
}

export function resolveLocale(value: unknown): Locale {
  if (typeof value !== "string") return DEFAULT_LOCALE;
  const trimmed = value.trim().toLowerCase();
  return isSupportedLocale(trimmed) ? trimmed : DEFAULT_LOCALE;
}

export function getLocaleDirection(
  locale: string,
  overrides?: Readonly<Record<string, TextDirection>>,
): TextDirection {
  const normalized = typeof locale === "string" ? locale.trim().toLowerCase() : "";
  if (!normalized) return "ltr";
  if (overrides && Object.hasOwn(overrides, normalized)) {
    return overrides[normalized];
  }
  if (isSupportedLocale(normalized)) {
    return LOCALE_METADATA[normalized].dir;
  }
  const baseSubtag = normalized.split("-")[0];
  if (overrides && Object.hasOwn(overrides, baseSubtag)) {
    return overrides[baseSubtag];
  }
  return RTL_LOCALES.has(baseSubtag) ? "rtl" : "ltr";
}

export function lookupTranslation(
  dictionary: TranslationDictionary | undefined,
  key: string,
): string | undefined {
  if (!dictionary || typeof key !== "string") return undefined;
  const trimmed = key.trim();
  if (!trimmed) return undefined;

  // Prefer direct flat key lookup (matches apps/web/src/i18n/*.json format).
  if (Object.hasOwn(dictionary, trimmed)) {
    const direct = dictionary[trimmed];
    if (typeof direct === "string" && direct.trim() !== "") {
      return direct;
    }
  }

  // Fallback to nested object traversal for dotted keys (e.g. "dashboard.title").
  const segments = trimmed.split(".");
  let current: string | TranslationDictionary | undefined = dictionary;
  for (const segment of segments) {
    if (!segment || typeof current !== "object" || current === null) {
      return undefined;
    }
    if (!Object.hasOwn(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }

  return typeof current === "string" && current.trim() !== "" ? current : undefined;
}

export function translate(
  locale: unknown,
  key: string,
  dictionaries: Partial<Record<string, TranslationDictionary>> = LOCALE_DICTIONARIES,
): string {
  if (typeof key !== "string") return "";
  const trimmedKey = key.trim();
  if (!trimmedKey) return "";

  const resolved = resolveLocale(locale);
  const localized = lookupTranslation(dictionaries[resolved], trimmedKey);
  if (localized !== undefined) return localized;

  if (resolved !== DEFAULT_LOCALE) {
    const fallback = lookupTranslation(dictionaries[DEFAULT_LOCALE], trimmedKey);
    if (fallback !== undefined) return fallback;
  }

  return trimmedKey;
}

export function createTranslator(
  locale: unknown,
  dictionaries: Partial<Record<string, TranslationDictionary>> = LOCALE_DICTIONARIES,
): (key: string) => string {
  const resolved = resolveLocale(locale);
  return (key: string) => translate(resolved, key, dictionaries);
}

export function readStoredLocale(
  storage?: Pick<Storage, "getItem"> | null,
): Locale {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== "undefined"
          ? window.localStorage
          : null;
    if (!target) return DEFAULT_LOCALE;
    return resolveLocale(target.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return DEFAULT_LOCALE;
  }
}

export function persistLocale(
  locale: unknown,
  storage?: Pick<Storage, "setItem"> | null,
): Locale {
  const resolved = resolveLocale(locale);
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof window !== "undefined"
          ? window.localStorage
          : null;
    target?.setItem(LOCALE_STORAGE_KEY, resolved);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
  return resolved;
}

export function applyDocumentLocale(
  locale: unknown,
  doc?: Pick<Document, "documentElement"> | null,
): { lang: Locale; dir: TextDirection } {
  const lang = resolveLocale(locale);
  const dir = getLocaleDirection(lang);
  try {
    const target =
      doc !== undefined
        ? doc
        : typeof document !== "undefined"
          ? document
          : null;
    if (target?.documentElement) {
      target.documentElement.lang = lang;
      target.documentElement.dir = dir;
    }
  } catch {
    // Ignore non-DOM environments.
  }
  return { lang, dir };
}
