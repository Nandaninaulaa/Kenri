"use client";

import { useId } from "react";
import { useI18n } from "./locale-provider";

export function LocaleSwitcher() {
  const { locale, locales, setLocale, t } = useI18n();
  const selectId = useId();

  return (
    <div className="locale-switcher">
      <label className="sr-only" htmlFor={selectId}>
        {t("locale.label")}
      </label>
      <select
        id={selectId}
        className="locale-select"
        aria-label={t("locale.label")}
        value={locale}
        onChange={(event) => setLocale(event.target.value)}
      >
        {locales.map((item) => (
          <option key={item.code} value={item.code} lang={item.code} dir={item.dir}>
            {item.nativeName}
          </option>
        ))}
      </select>
    </div>
  );
}
