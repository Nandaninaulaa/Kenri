"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  loadCachedCatalogSearch,
  saveCachedCatalogSearch,
  searchLivePrograms,
  programDetailHref,
  catalogReturnHref,
  saveProgramHref,
  toCheckFromLive,
  workspaceKey,
  type ProgramSearchResult,
  type ProgramSearchFacets,
} from "../lib/cloud-programs";
import { CategoryIcon, Icon } from "./ui-icon";
import { useI18n } from "./locale-provider";
import { classifyFreshness, resolveReviewDate } from "../lib/freshness";
import { RegionalBundlePanel } from "./regional-bundle-panel";
import { groupRegions } from "../lib/region-search";

const popular = ["Income & savings", "Health", "Housing", "Education", "Families"];
const pageSize = 9;

interface Filters {
  query: string;
  region: string;
  category: string;
  checksOnly: boolean;
}

const defaults: Filters = { query: "", region: "", category: "", checksOnly: false };

function readFilters(): Filters {
  const params = new URLSearchParams(window.location.search);
  return {
    query: params.get("q") ?? "",
    region: params.get("region") ?? "",
    category: params.get("support") ?? "",
    checksOnly: params.get("private") === "1",
  };
}

export function Catalog() {
  const { t } = useI18n();
  const [filters, setFilters] = useState<Filters>(defaults);
  const [ready, setReady] = useState(false);

  const [result, setResult] =
    useState<ProgramSearchResult | null>(null);
const [facets, setFacets] =
  useState<ProgramSearchFacets>({
    regions: [],
    categories: [],
  });
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [cloudError, setCloudError] = useState(false);
  const [usingCachedFallback, setUsingCachedFallback] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const [moreError, setMoreError] = useState(false);

  const grid = useRef<HTMLUListElement>(null);
  const nextFocus = useRef<number | null>(null);
  const forceRefresh = useRef(false);

  const activeRequest =
    useRef<AbortController | null>(null);

  function resetResults() {
    activeRequest.current?.abort("reset");
    nextFocus.current = null;

    setResult(null);
    setLoading(true);
    setLoadingMore(false);
    setCloudError(false);
    setUsingCachedFallback(false);
    setMoreError(false);
  }

  function retrySearch() {
    activeRequest.current?.abort("retry");
    forceRefresh.current = true;
    setLoadingMore(false);
    setMoreError(false);
    setRetryTick((previous) => previous + 1);
  }

  // Restore filters from the URL.
  useEffect(() => {
    const restore = () => {
      resetResults();
      setFilters(readFilters());
      setReady(true);
    };

    restore();

    window.addEventListener("popstate", restore);

    return () => {
      window.removeEventListener("popstate", restore);
    };
  }, []);

  // Fetch only the first page when filters change.
  useEffect(() => {
    if (!ready) return;

    const refresh = forceRefresh.current;
    forceRefresh.current = false;
    const controller = new AbortController();
    activeRequest.current = controller;

    setLoading(true);
    setCloudError(false);
    setUsingCachedFallback(false);

    const searchParams = {
      query: filters.query,
      region: filters.region,
      category: filters.category,
      hasCheck: filters.checksOnly,
      limit: pageSize,
    };

    const timer = window.setTimeout(() => {
      void searchLivePrograms(searchParams, controller.signal, { refresh })
        .then((page) => {
          if (controller.signal.aborted) return;

          if (!page.fromCache) saveCachedCatalogSearch(searchParams, page);
          setResult(page);
          setFacets(page.facets);
          setUsingCachedFallback(Boolean(page.fromCache));
          setLoading(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;

          const cached = loadCachedCatalogSearch(searchParams);
          if (cached) {
            setResult(cached);
            setFacets(cached.facets);
            setUsingCachedFallback(true);
            setCloudError(false);
            setLoading(false);
            return;
          }

          setCloudError(true);
          setLoading(false);
        });
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort("cleanup");
      activeRequest.current?.abort("cleanup");
    };
  }, [filters, ready, retryTick]);

  // Restore keyboard focus after loading more programs.
  useEffect(() => {
    if (nextFocus.current === null) return;

    grid.current
      ?.querySelectorAll<HTMLAnchorElement>("h3 a")
      [nextFocus.current]?.focus();

    nextFocus.current = null;
  }, [result]);

  function change(next: Filters) {
    const url = new URL(window.location.href);

    const entries = {
      q: next.query,
      region: next.region,
      support: next.category,
      private: next.checksOnly ? "1" : "",
    };

    for (const [key, value] of Object.entries(entries)) {
      if (value) {
        url.searchParams.set(key, value);
      } else {
        url.searchParams.delete(key);
      }
    }

    window.history.replaceState(
      window.history.state,
      "",
      url,
    );

    resetResults();
    setFilters({ ...next });
  }

  async function loadMore() {
    if (
      loading ||
      loadingMore ||
      !result?.has_more ||
      !result.next_cursor
    ) {
      return;
    }

    const controller = new AbortController();

    activeRequest.current?.abort();
    activeRequest.current = controller;

    setLoadingMore(true);
    setMoreError(false);
    try {
      const page = await searchLivePrograms(
        {
          query: filters.query,
          region: filters.region,
          category: filters.category,
          hasCheck: filters.checksOnly,
          limit: pageSize,
          cursor: result.next_cursor,
        },
        controller.signal,
      );

      if (controller.signal.aborted) return;

      if (
        page.has_more &&
        page.next_cursor?.id === result.next_cursor.id &&
        page.next_cursor?.published_at ===
          result.next_cursor.published_at
      ) {
        throw new Error("Pagination cursor did not advance.");
      }

      const existingIds = new Set(
        result.programs.map((program) => program.id),
      );

      const newPrograms = page.programs.filter(
        (program) => !existingIds.has(program.id),
      );

      if (newPrograms.length > 0) {
        nextFocus.current = result.programs.length;
      }

      setResult({
  ...page,
  programs: [
    ...result.programs,
    ...newPrograms,
  ],
});

setFacets(page.facets);
    } catch {
      if (!controller.signal.aborted) {
        setMoreError(true);
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoadingMore(false);
      }
    }
  }

  const { query, region, category, checksOnly } = filters;

  const results = (result?.programs ?? []).map((program) => ({
    ...program,
    hasCheck: Boolean(toCheckFromLive(program)),
  }));

  const regions = [
    ...new Set(facets.regions.concat(region || [])),
  ].sort();

  const groupedRegions = groupRegions(regions);

  const categories = [
    ...new Set(facets.categories.concat(category || [])),
  ].sort();
  const totalCount = result?.total_count ?? 0;
  const catalogCount = result?.catalog_count ?? 0;


  return (
    <>
      <RegionalBundlePanel />
      <div className="catalog">
      <div className="filter-panel panel">
        <p className="screener-callout">
          <a href="#screen">{t("screener.catalog_link")}</a>
        </p>
        <label className="search-field">{t("catalog.search_label")}<span className="search-input">
          <Icon name="search" />
          <input type="search" value={query} onChange={(event) => change({ ...filters, query: event.target.value })} placeholder={t("catalog.search_placeholder")} />
        </span></label>
        <div className="filters">
          <label>{t("catalog.region_label")}<select value={region} onChange={(event) => change({ ...filters, region: event.target.value })}>
            <option value="">{t("catalog.all_regions")}</option>
            {groupedRegions.map(({ group, regions: groupNames }) => (
              <optgroup key={group} label={group}>
                {groupNames.map((name) => <option key={name} value={name}>{name}</option>)}
              </optgroup>
            ))}
          </select></label>
          <label>{t("catalog.category_label")}<select value={category} onChange={(event) => change({ ...filters, category: event.target.value })}>
            <option value="">{t("catalog.all_categories")}</option>
            {categories.map((name) => <option key={name}>{name}</option>)}
          </select></label>
        </div>
        <div className="filter-options">
          <label className="checkbox"><input type="checkbox" checked={checksOnly} onChange={(event) => change({ ...filters, checksOnly: event.target.checked })} /> {t("catalog.checks_only")}</label>
          {(query || region || category || checksOnly) && <button className="text-button" type="button" onClick={() => change(defaults)}>{t("catalog.clear_filters")}</button>}
        </div>
      </div>
      <div className="catalog-results">
        {cloudError && (
          <div className="checker-message" role="alert">
            <span>
              Published listings could not load from the database. Check your connection or workspace configuration.
            </span>{" "}
            <button
              type="button"
              className="secondary"
              onClick={retrySearch}
            >
              {t("catalog.retry")}
            </button>
          </div>
        )}
        {usingCachedFallback && (
          <div className="checker-message" role="status">
            <span>
              Showing saved catalog listings. Retry to refresh them.
            </span>{" "}
            <button
              type="button"
              className="secondary"
              onClick={retrySearch}
            >
              {t("catalog.retry")}
            </button>
          </div>
        )}
        <div className="popular" role="group" aria-label={t("catalog.popular_label")}>
          {popular.map((name) => (
            <button key={name} type="button" aria-pressed={category === name} onClick={() => change({ ...filters, category: category === name ? "" : name })}>{name}</button>
          ))}
        </div>
        <p className="result-count" role="status">
          {loading
  ? t("catalog.loading")
  : cloudError
    ? t("catalog.unavailable")
    : `${totalCount} ${totalCount === 1 ? "program" : "programs"}`}
        </p>
       {!loading && !cloudError && results.length === 0 ? (
          <div className="panel empty">
            <CategoryIcon category="" />
            <h3>{catalogCount === 0 ? t("catalog.empty_title") : t("catalog.empty_filtered_title")}</h3>
            <p>{catalogCount === 0 ? "Sign in to the workspace to submit, review, and publish benefit programs." : "Try a different search or browse all programs."}</p>
            {catalogCount === 0
              ? <Link className="button secondary" href="/workspace/">{t("catalog.open_workspace")}</Link>
              : <button className="secondary" type="button" onClick={() => change(defaults)}>{t("catalog.reset_search")}</button>}
          </div>
        ) : (
          <>
            <ul className="program-grid" ref={grid}>
              {results.map((program) => {
                const rpInputs = (program.rulepack_spec as { inputs?: unknown } | undefined)?.inputs;
                const qs = program.questions_spec;
                const questionCount = Array.isArray(rpInputs) && qs
                  ? rpInputs.filter((inp) => inp && typeof inp === "object" && typeof (inp as { id?: unknown }).id === "string" && Object.hasOwn(qs, (inp as { id: string }).id)).length
                  : qs
                    ? Object.keys(qs).length
                    : 0;
                const freshness = classifyFreshness(resolveReviewDate(program));
                return (
                  <li className="panel program-card" key={program.id}>
                    <div className="card-top">
                      <CategoryIcon category={category || program.category} />
                      <span className={program.hasCheck ? "tag check-tag" : "tag"}>
                        {program.hasCheck ? `Private check · ${questionCount}q` : t("catalog.guidance_badge")}
                      </span>
                      <span className="tag" data-freshness={freshness.status}>
                        {freshness.label}
                      </span>
                    </div>
                    <p className="card-meta">{program.region} <span aria-hidden="true">·</span> {program.category}</p>
                    <h3>
                      <Link
                        href={programDetailHref(program.id, catalogReturnHref(filters))}
                        prefetch={false}
                      >
                        {program.title}
                      </Link>
                    </h3>
                    <p className="card-description">{program.description}</p>
                    <p className="card-meta">
                      {program.authority} <span aria-hidden="true">·</span> {program.published_at.slice(0, 10)}
                    </p>
                    <div className="card-actions">
                      {workspaceKey && <Link className="card-save" href={saveProgramHref(`published-${program.id}`)}
                        aria-label={`Save ${program.title} for later`} prefetch={false}>{t("catalog.save_for_later")}</Link>}
                      <span className="card-arrow"><Icon name="arrow" /></span>
                    </div>
                  </li>
                );
              })}
            </ul>
            {!loading && !cloudError && totalCount > pageSize && (
  <div className="more-results">
    <p>
      Showing {results.length} of {totalCount} programs
    </p>

    {moreError && (
      <p className="checker-message" role="alert">
        Could not load more programs. Please try again.
      </p>
    )}

    {result?.has_more && (
      <button
        className="secondary"
        type="button"
        disabled={loadingMore}
        onClick={() => void loadMore()}
      >
        {loadingMore
          ? t("catalog.loading_more")
          : t("catalog.load_more")}

        <Icon name="down" />
      </button>
    )}
  </div>
)}
          </>
        )}
      </div>
      </div>
    </>
  );
}
