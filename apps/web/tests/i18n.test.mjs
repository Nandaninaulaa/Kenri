import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  DEFAULT_LOCALE,
  LOCALE_DICTIONARIES,
  LOCALE_METADATA,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  applyDocumentLocale,
  createTranslator,
  getLocaleDirection,
  isSupportedLocale,
  persistLocale,
  readStoredLocale,
  resolveLocale,
  translate,
} from "../src/lib/i18n.ts";

function createMemoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
  };
}

test("defaults to English and supports all five required locales", () => {
  assert.equal(DEFAULT_LOCALE, "en");
  assert.deepEqual(SUPPORTED_LOCALES, ["en", "hi", "bn", "ta", "es"]);

  for (const locale of SUPPORTED_LOCALES) {
    assert.equal(isSupportedLocale(locale), true);
    assert.equal(LOCALE_METADATA[locale].code, locale);
    assert.equal(LOCALE_METADATA[locale].dir, "ltr");
    assert.ok(LOCALE_METADATA[locale].nativeName.trim().length > 0);
  }
});

test("resolves invalid locales safely to English", () => {
  assert.equal(resolveLocale("fr"), "en");
  assert.equal(resolveLocale(""), "en");
  assert.equal(resolveLocale(null), "en");
  assert.equal(resolveLocale(undefined), "en");
  assert.equal(resolveLocale(42), "en");
  assert.equal(resolveLocale(" HI "), "hi");
  assert.equal(resolveLocale("ES"), "es");
});

test("persists and restores locale via storage", () => {
  const storage = createMemoryStorage();
  assert.equal(readStoredLocale(storage), "en");

  for (const locale of SUPPORTED_LOCALES) {
    const saved = persistLocale(locale, storage);
    assert.equal(saved, locale);
    assert.equal(storage.getItem(LOCALE_STORAGE_KEY), locale);
    assert.equal(readStoredLocale(storage), locale);
  }

  // Invalid stored value falls back to English.
  storage.setItem(LOCALE_STORAGE_KEY, "invalid-code");
  assert.equal(readStoredLocale(storage), "en");

  // Invalid value passed to persistLocale stores English.
  persistLocale("xx", storage);
  assert.equal(storage.getItem(LOCALE_STORAGE_KEY), "en");
});

test("supports switching locales and looking up flat dictionary keys", () => {
  const enTitle = translate("en", "nav.programs");
  assert.equal(enTitle, "Programs");
  assert.equal(translate("hi", "nav.programs"), "योजनाएं");
  assert.equal(translate("bn", "nav.programs"), "প্রকল্পসমূহ");
  assert.equal(translate("ta", "nav.programs"), "திட்டங்கள்");
  assert.equal(translate("es", "nav.programs"), "Programas");

  const tEs = createTranslator("es");
  assert.equal(tEs("app.tagline"), LOCALE_DICTIONARIES.es["app.tagline"]);
});

test("supports nested translation key lookup", () => {
  const dictionaries = {
    en: {
      dashboard: {
        title: "Overview",
        stats: {
          active: "Active programs",
        },
      },
    },
    es: {
      dashboard: {
        title: "Resumen",
      },
    },
  };

  assert.equal(translate("en", "dashboard.title", dictionaries), "Overview");
  assert.equal(translate("es", "dashboard.title", dictionaries), "Resumen");
  assert.equal(translate("es", "dashboard.stats.active", dictionaries), "Active programs");
});

test("falls back to English when a key is missing in the active locale", () => {
  const dictionaries = {
    en: {
      "only.in.english": "English fallback text",
    },
    hi: {
      "only.in.english": "   ",
    },
  };

  assert.equal(
    translate("hi", "only.in.english", dictionaries),
    "English fallback text",
  );
  assert.equal(
    translate("es", "only.in.english", dictionaries),
    "English fallback text",
  );
});

test("falls back to the key itself when missing in English too", () => {
  assert.equal(translate("en", "missing.section.key"), "missing.section.key");
  assert.equal(translate("hi", "missing.section.key"), "missing.section.key");
  assert.equal(translate("en", ""), "");
  assert.equal(translate("en", "   "), "");
});

test("updates documentElement lang and dir dynamically", () => {
  const mockDoc = { documentElement: { lang: "", dir: "" } };

  const hiResult = applyDocumentLocale("hi", mockDoc);
  assert.deepEqual(hiResult, { lang: "hi", dir: "ltr" });
  assert.equal(mockDoc.documentElement.lang, "hi");
  assert.equal(mockDoc.documentElement.dir, "ltr");

  const invalidResult = applyDocumentLocale("zz", mockDoc);
  assert.deepEqual(invalidResult, { lang: "en", dir: "ltr" });
  assert.equal(mockDoc.documentElement.lang, "en");
  assert.equal(mockDoc.documentElement.dir, "ltr");
});

test("supports RTL direction detection for future RTL locales", () => {
  assert.equal(getLocaleDirection("en"), "ltr");
  assert.equal(getLocaleDirection("hi"), "ltr");
  assert.equal(getLocaleDirection("ar"), "rtl");
  assert.equal(getLocaleDirection("ar-EG"), "rtl");
  assert.equal(getLocaleDirection("he"), "rtl");
  assert.equal(getLocaleDirection("fa"), "rtl");
  assert.equal(getLocaleDirection("ur-PK"), "rtl");
  assert.equal(getLocaleDirection("xx-rtl", { "xx-rtl": "rtl" }), "rtl");
});

test("web app integrates LocaleProvider, LocaleSwitcher, and logical CSS", () => {
  const layout = fs.readFileSync("apps/web/src/app/layout.tsx", "utf8");
  const chrome = fs.readFileSync("apps/web/src/app/site-chrome.tsx", "utf8");
  const switcher = fs.readFileSync("apps/web/src/app/locale-switcher.tsx", "utf8");
  const css = fs.readFileSync("apps/web/src/app/globals.css", "utf8");

  assert.match(layout, /<LocaleProvider>/);
  assert.match(layout, /dir=\{defaultDir\}/);
  assert.match(layout, /suppressHydrationWarning/);
  assert.match(chrome, /<LocaleSwitcher\s*\/>/);
  assert.match(switcher, /aria-label=\{t\("locale\.label"\)\}/);
  assert.match(css, /padding-inline-start:/);
  assert.match(css, /margin-inline-start:/);
  assert.match(css, /inset-inline-start:/);
  assert.match(css, /text-align:\s*start;/);
});
