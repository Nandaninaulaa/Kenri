
"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { displayDate } from "../../../lib/programs";
import {
  fetchLiveProgramById,
  saveProgramHref,
  toCheckFromLive,
  workspaceKey,
  type LiveProgram,
} from "../../../lib/cloud-programs";

import { CategoryIcon, Icon } from "../../ui-icon";
import { useI18n } from "../../locale-provider";
import { classifyFreshness, resolveReviewDate } from "../../../lib/freshness";
import { EligibilityCheck } from "./eligibility-check";

export default function ProgramDetailPage() {
  const { t } = useI18n();
  const [program, setProgram] = useState<LiveProgram | null>();
  const [error, setError] = useState("");
  const [returnHref, setReturnHref] = useState("/#browse");

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);

    // Restore the catalog URL containing the user's filters.
    const requestedReturn = params.get("returnTo");

    if (requestedReturn) {
      try {
        const returnUrl = new URL(
          requestedReturn,
          window.location.origin
        );

        if (
          returnUrl.origin === window.location.origin &&
          returnUrl.pathname === "/" &&
          (returnUrl.hash === "#browse" || returnUrl.hash === "#screen")
        ) {
          setReturnHref(
            `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`
          );
        }
      } catch {
        // Keep the default catalog URL when the return URL is invalid.
      }
    }

    const id = params.get("id") ?? params.get("slug") ?? "";

    if (!id) {
      setProgram(null);
      return;
    }

    let active = true;

    void fetchLiveProgramById(id)
      .then((row) => {
        if (active) setProgram(row);
      })
      .catch((err: Error) => {
        if (active) setError(err.message);
      });

    return () => {
      active = false;
    };
  }, []);

  if (program === undefined && !error) {
    return (
      <main id="main" className="shell detail">
        <Link className="back-link" href={returnHref}>
          <Icon name="back" /> {t("detail.back")}
        </Link>

        <p role="status">{t("detail.loading")}</p>
      </main>
    );
  }

  if (error || !program) {
    return (
      <main id="main" className="shell detail">
        <Link className="back-link" href={returnHref}>
          <Icon name="back" /> {t("detail.back")}
        </Link>

        <section className="panel">
          <h1>{t("detail.not_found")}</h1>
          <p>
            {error ||
              "This listing may have been withdrawn or the link is incomplete."}
          </p>
        </section>
      </main>
    );
  }

  const check = toCheckFromLive(program);
  const freshness = classifyFreshness(resolveReviewDate(program));

  const rawCriteria = (
    program.rulepack_spec as { criteria?: unknown } | undefined
  )?.criteria;
  const verificationDocs: { id: string; label: string }[] = Array.isArray(rawCriteria)
    ? rawCriteria
      .filter(
        (item): item is { id: string; kind?: string; label?: string; description?: string } =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as { id?: unknown }).id === "string" &&
          (item as { kind?: unknown }).kind === "verify",
      )
      .map((item) => ({
        id: item.id,
        label:
          (typeof item.label === "string" && item.label.trim()) ||
          (typeof item.description === "string" && item.description.trim()) ||
          (check?.criteria && Object.hasOwn(check.criteria, item.id) ? check.criteria[item.id] : "") ||
          item.id.replace(/[_-]+/g, " "),
      }))
    : [];

  return (
    <main id="main" className="shell detail">
      <Link className="back-link no-print" href={returnHref}>
        <Icon name="back" /> {t("detail.back")}
      </Link>

      <section className="detail-intro no-print">
        <div className="detail-meta">
          <CategoryIcon category={program.category} />

          <p className="eyebrow">
            {program.region} <span aria-hidden="true">·</span>{" "}
            {program.category} <span aria-hidden="true">·</span>{" "}
            {program.authority}
          </p>
          <span className="tag" data-freshness={freshness.status}>
            {freshness.label}
          </span>
        </div>

        <h1>{program.title}</h1>

        <p>{program.description}</p>

        <p className="source-date">
          Published{" "}
          <time dateTime={program.published_at.slice(0, 10)}>
            {displayDate(program.published_at.slice(0, 10))}
          </time>

          {check
            ? ` · ${Object.keys(check.questions).length} local check questions · Rulepack ${check.id}`
            : " · Official guidance link"}
        </p>

        {workspaceKey && (
          <Link
            className="button secondary detail-save"
            href={saveProgramHref(`published-${program.id}`)}
            prefetch={false}
          >
            {t("catalog.save_for_later")}
          </Link>
        )}
      </section>

      <div className={check ? "detail-grid no-print" : "detail-grid guidance-only no-print"}>
        {check && (
          <EligibilityCheck
            key={program.id}
            vaultId={program.id}
            program={program.slug ?? program.id}
            programTitle={program.title}
            check={check}
            inlineRulepack={program.rulepack_spec}
            region={program.region}
          />
        )}

        <aside
          className="panel guidance"
          aria-labelledby="guidance-heading"
        >
          <span className="guidance-icon">
            <Icon name="book" />
          </span>

          <h2 id="guidance-heading">{t("detail.official_guidance")}</h2>

          {check && <p>{check.scope}</p>}

          <p>
            {check?.next ??
              `Use ${program.authority} to check up-to-date requirements and how to get support.`}
          </p>

          <a
            className="official-link"
            href={program.source}
            rel="noreferrer"
          >
            Read the guidance from {program.authority}{" "}
            <Icon name="external" />
          </a>

          <p className="source-date">
            Published{" "}
            <time dateTime={program.published_at.slice(0, 10)}>
              {displayDate(program.published_at.slice(0, 10))}
            </time>
          </p>
        </aside>
      </div>

      <section
        className="panel print-checklist"
        aria-labelledby="print-checklist-heading"
      >
        <div className="print-checklist-header">
          <div>
            <p className="eyebrow">Official next-steps checklist</p>
            <h2 id="print-checklist-heading">{program.title}</h2>
            <p className="source-date">
              {program.authority} <span aria-hidden="true">·</span> {program.region}{" "}
              <span aria-hidden="true">·</span> {program.category}
            </p>
          </div>
          <button
            type="button"
            className="secondary no-print"
            onClick={() => window.print()}
            aria-label={`Print official next-steps checklist for ${program.title}`}
          >
            Print Checklist
          </button>
        </div>

        <p className="print-privacy-note">
          This checklist includes only official scheme guidance and document requirements. Personal eligibility answers are never included.
        </p>

        <dl className="print-checklist-meta">
          <div>
            <dt>Official source URL</dt>
            <dd>
              <a className="print-source-url" href={program.source} rel="noreferrer">
                {program.source}
              </a>
            </dd>
          </div>
          <div>
            <dt>Published date</dt>
            <dd>
              <time dateTime={program.published_at.slice(0, 10)}>
                {displayDate(program.published_at.slice(0, 10))}
              </time>
            </dd>
          </div>
          {check && (
            <div>
              <dt>Rulepack reference</dt>
              <dd>{check.id}</dd>
            </div>
          )}
        </dl>

        <h3>Required verification documents</h3>
        {verificationDocs.length > 0 ? (
          <ul className="print-checklist-items">
            {verificationDocs.map((doc) => (
              <li key={doc.id}>
                <span className="print-checkbox" aria-hidden="true" />
                <span>{doc.label}</span>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="print-checklist-items">
            <li>
              <span className="print-checkbox" aria-hidden="true" />
              <span>
                Review the official source page for the current list of required identity, residency, or income documents.
              </span>
            </li>
          </ul>
        )}

        <h3>Official next steps</h3>
        {check?.scope && <p>{check.scope}</p>}
        <p>
          {check?.next ??
            `Visit the official guidance from ${program.authority} to confirm current eligibility rules and application steps.`}
        </p>
      </section>
    </main>
  );
}
