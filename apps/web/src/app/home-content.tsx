"use client";

import Link from "next/link";
import { Catalog } from "./catalog";
import { LifeEventScreener } from "./life-event-screener";
import { useI18n } from "./locale-provider";
import { Icon } from "./ui-icon";

export function HomeContent() {
  const { t } = useI18n();

  return (
    <>
      <section className="hero shell" aria-labelledby="hero-title">
        <div className="hero-copy">
          <p className="eyebrow">{t("home.eyebrow")}</p>
          <h1 id="hero-title">
            {t("home.title_prefix")}<br /> <em>{t("home.title_emphasis")}</em>
          </h1>
          <p>{t("home.subtitle")}</p>
          <div className="hero-actions">
            <a className="button primary" href="#screen">{t("home.screen")} <Icon name="arrow" /></a>
            <a className="quiet-link" href="#browse">{t("home.explore")} <Icon name="arrow" /></a>
            <Link className="quiet-link" href="/workspace/">{t("home.contribute")} <Icon name="arrow" /></Link>
          </div>
          <p className="hero-meta">
            {t("home.meta_live")} <span aria-hidden="true">·</span> {t("home.meta_wasm")}
          </p>
        </div>
        <div className="hero-art" aria-hidden="true">
          {/* Static export serves an optimized local source. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/community-hero.webp" width="1000" height="750" alt="" fetchPriority="high" />
        </div>
      </section>

      <section id="checks" className="check-band" aria-labelledby="checks-heading">
        <div className="shell check-band-inner">
          <div className="section-heading">
            <h2 id="checks-heading">{t("checks.heading")}</h2>
            <p>{t("checks.subtitle")}</p>
          </div>
          <ul className="featured-grid">
            <li className="featured-card">
              <Icon name="shield" />
              <p className="card-meta">Zero exfiltration</p>
              <h3><a href="#browse">Answers stay in your tab</a></h3>
              <p className="card-meta">Personal inputs are evaluated locally in Go WebAssembly and never posted to a server.</p>
            </li>
            <li className="featured-card">
              <Icon name="check" />
              <p className="card-meta">Three-valued logic</p>
              <h3><a href="#browse">Clear boundary outcomes</a></h3>
              <p className="card-meta">Unanswered questions return needs-info prompts instead of silent guesses.</p>
            </li>
            <li className="featured-card">
              <Icon name="book" />
              <p className="card-meta">Official citations</p>
              <h3><a href="#updates">Audited source links</a></h3>
              <p className="card-meta">Every program links to its official issuing agency, and rulepacks carry review deadlines.</p>
            </li>
          </ul>
        </div>
      </section>

      <div className="shell content">
        <section id="screen" className="screener-section" aria-labelledby="screen-heading">
          <div className="section-heading">
            <h2 id="screen-heading">{t("screener.heading")}</h2>
            <p>{t("screener.subtitle")}</p>
          </div>
          <LifeEventScreener />
        </section>

        <section id="browse" aria-labelledby="browse-heading">
          <div className="section-heading">
            <h2 id="browse-heading">{t("browse.heading")}</h2>
            <p>{t("browse.subtitle")}</p>
          </div>
          <Catalog />
        </section>

        <section id="updates" className="updates" aria-labelledby="updates-heading">
          <div className="section-heading">
            <h2 id="updates-heading">{t("updates.heading")}</h2>
            <p>{t("updates.subtitle")}</p>
          </div>
          <div className="update-grid">
            <article className="panel update">
              <p className="card-meta">Workspace workflow</p>
              <h3><Link href="/workspace/" prefetch={false}>Multi-role review before publication</Link></h3>
              <p className="muted">Contributors, moderators, reviewers, and admins verify official HTTPS sources and attached rulepacks before listings appear in the live directory.</p>
              <Link href="/workspace/" prefetch={false}>{t("catalog.open_workspace")} <Icon name="arrow" /></Link>
            </article>
            <article className="panel update">
              <p className="card-meta">Open specification</p>
              <h3><a href="https://github.com/SynthReaper/Kenri" rel="noreferrer">Deterministic rules &amp; conformance</a></h3>
              <p className="muted">Rulepack schemas, boundary tests, and security checks are maintained openly so anyone can audit how eligibility decisions are produced.</p>
              <a href="https://github.com/SynthReaper/Kenri/issues" rel="noreferrer">{t("footer.roadmap")} <Icon name="external" /></a>
            </article>
          </div>
        </section>
      </div>
    </>
  );
}
