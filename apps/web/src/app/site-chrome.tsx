"use client";

import Link from "next/link";
import { useI18n } from "./locale-provider";
import { LocaleSwitcher } from "./locale-switcher";
import { Icon } from "./ui-icon";

export function SiteHeader({ showWorkspace }: { showWorkspace: boolean }) {
  const { t } = useI18n();

  return (
    <>
      <a href="#main" className="skip">{t("nav.skip")}</a>
      <header className="site-header">
        <div className="shell header-inner">
          <Link className="brand" href="/">
            <span className="brand-mark" aria-hidden="true"><i /><i /><i /><i /></span>
            Kenri
          </Link>
          <nav aria-label={t("nav.main_label")}>
            <Link href="/#screen">{t("nav.screen")}</Link>
            <Link href="/#browse">{t("nav.programs")}</Link>
            <Link href="/#updates">{t("nav.updates")}</Link>
          </nav>
          <div className="header-controls">
            <LocaleSwitcher />
            {showWorkspace ? (
              <Link className="button nav-action" href="/workspace/" prefetch={false}>
                {t("nav.workspace")} <Icon name="arrow" />
              </Link>
            ) : (
              <Link className="button nav-action" href="/#screen">
                {t("nav.private_checks")} <Icon name="arrow" />
              </Link>
            )}
          </div>
        </div>
      </header>
    </>
  );
}

export function SiteFooter({ showWorkspace }: { showWorkspace: boolean }) {
  const { t } = useI18n();

  return (
    <footer className="site-footer">
      <div className="shell footer-inner">
        <div>
          <Link className="brand" href="/">
            <span className="brand-mark" aria-hidden="true"><i /><i /><i /><i /></span>
            Kenri
          </Link>
          <p>{t("footer.tagline")}</p>
        </div>
        <nav aria-label={t("footer.nav_label")}>
          <Link href="/#screen">{t("nav.screen")}</Link>
          <Link href="/#browse">{t("nav.programs")}</Link>
          <Link href="/#updates">{t("nav.updates")}</Link>
          {showWorkspace && (
            <Link href="/workspace/" prefetch={false}>{t("footer.member_workspace")}</Link>
          )}
          <a href="https://github.com/SynthReaper/Kenri/issues" rel="noreferrer">
            {t("footer.roadmap")} <Icon name="external" />
          </a>
        </nav>
      </div>
    </footer>
  );
}
