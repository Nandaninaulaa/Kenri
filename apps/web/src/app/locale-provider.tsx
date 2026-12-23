"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  DEFAULT_LOCALE,
  LOCALE_METADATA,
  SUPPORTED_LOCALES,
  applyDocumentLocale,
  getLocaleDirection,
  persistLocale,
  readStoredLocale,
  resolveLocale,
  translate,
  type Locale,
  type LocaleMetadata,
  type TextDirection,
} from "../lib/i18n";

export interface I18nContextValue {
  locale: Locale;
  dir: TextDirection;
  locales: readonly LocaleMetadata[];
  setLocale: (next: string) => void;
  t: (key: string) => string;
}

const ALL_LOCALES: readonly LocaleMetadata[] = SUPPORTED_LOCALES.map(
  (code) => LOCALE_METADATA[code],
);

const defaultContextValue: I18nContextValue = {
  locale: DEFAULT_LOCALE,
  dir: getLocaleDirection(DEFAULT_LOCALE),
  locales: ALL_LOCALES,
  setLocale: () => {},
  t: (key: string) => translate(DEFAULT_LOCALE, key),
};

const I18nContext = createContext<I18nContextValue>(defaultContextValue);

export function LocaleProvider({ children }: { children: ReactNode }) {
  // Start with DEFAULT_LOCALE on both SSR and initial hydration pass
  // to guarantee zero hydration mismatches.
  const [locale, setLocaleState] = useState<Locale>(DEFAULT_LOCALE);

  useEffect(() => {
    const stored = readStoredLocale();
    setLocaleState(stored);
    applyDocumentLocale(stored);
  }, []);

  useEffect(() => {
    applyDocumentLocale(locale);
  }, [locale]);

  const setLocale = useCallback((next: string) => {
    const resolved = resolveLocale(next);
    persistLocale(resolved);
    applyDocumentLocale(resolved);
    setLocaleState(resolved);
  }, []);

  const t = useCallback((key: string) => translate(locale, key), [locale]);

  const dir = getLocaleDirection(locale);

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      dir,
      locales: ALL_LOCALES,
      setLocale,
      t,
    }),
    [locale, dir, setLocale, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export function useLocale(): Pick<I18nContextValue, "locale" | "dir" | "locales" | "setLocale"> {
  const { locale, dir, locales, setLocale } = useContext(I18nContext);
  return { locale, dir, locales, setLocale };
}
