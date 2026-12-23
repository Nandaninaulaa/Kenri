import type { Check } from "./programs";

export const workspaceKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

export function saveProgramHref(key: string) {
  return `/workspace/#save=${encodeURIComponent(key)}`;
}


export function programDetailHref(id: string, returnTo?: string) {
  const params = new URLSearchParams({ id });

  if (returnTo) {
    params.set("returnTo", returnTo);
  }

  return `/programs/detail/?${params.toString()}`;
}

export function catalogReturnHref(filters: {
  query: string;
  region: string;
  category: string;
  checksOnly: boolean;
}) {
  const params = new URLSearchParams();

  if (filters.query) params.set("q", filters.query);
  if (filters.region) params.set("region", filters.region);
  if (filters.category) params.set("support", filters.category);
  if (filters.checksOnly) params.set("private", "1");

  const query = params.toString();
  return `/${query ? `?${query}` : ""}#browse`;
}

export interface LiveProgram {
  id: string;
  slug?: string | null;
  title: string;
  region: string;
  category: string;
  authority: string;
  description: string;
  source: string;
  published_at: string;
  live_version?: number;
  review_by?: string | null;
  questions_spec?: Record<string, { label: string; hint?: string; min?: number; max?: number }>;
  rulepack_spec?: Record<string, unknown>;
}
export interface ProgramSearchCursor {
  published_at: string;
  id: string;
}

export interface ProgramSearchParams {
  query?: string;
  region?: string;
  category?: string;
  hasCheck?: boolean;
  limit?: number;
  cursor?: ProgramSearchCursor | null;
}

export interface ProgramSearchFacets {
  regions: string[];
  categories: string[];
}

export interface ProgramSearchResult {
  programs: LiveProgram[];
  total_count: number;
  catalog_count: number;
  facets: ProgramSearchFacets;
  has_more: boolean;
  next_cursor: ProgramSearchCursor | null;
  fromCache?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProgramSearchResult(value: unknown): value is ProgramSearchResult {
  if (!isRecord(value) || !isRecord(value.facets)) return false;

  const facets = value.facets;
  const nextCursor = value.next_cursor;
  return (
    Array.isArray(value.programs) &&
    typeof value.total_count === "number" &&
    Number.isSafeInteger(value.total_count) &&
    value.total_count >= 0 &&
    typeof value.catalog_count === "number" &&
    Number.isSafeInteger(value.catalog_count) &&
    value.catalog_count >= 0 &&
    Array.isArray(facets.regions) &&
    facets.regions.every((item) => typeof item === "string") &&
    Array.isArray(facets.categories) &&
    facets.categories.every((item) => typeof item === "string") &&
    typeof value.has_more === "boolean" &&
    (nextCursor === null ||
      (isRecord(nextCursor) &&
        typeof nextCursor.id === "string" &&
        typeof nextCursor.published_at === "string")) &&
    value.has_more === (nextCursor !== null)
  );
}

export function buildProgramSearchParams(
  params: ProgramSearchParams = {},
) {
  return {
    query_input: params.query?.trim() ?? "",
    region_input: params.region ?? "",
    category_input: params.category ?? "",
    has_check: params.hasCheck ?? false,
    page_limit: Math.max(
      1,
      Math.min(100, Math.trunc(params.limit ?? 9)),
    ),
    cursor_published_at: params.cursor?.published_at ?? null,
    cursor_id: params.cursor?.id ?? null,
  };
}
export function toCheckFromLive(program: LiveProgram): Check | undefined {
  const rp = program.rulepack_spec as { id?: string; criteria?: unknown } | undefined;
  const qs = program.questions_spec;
  if (!rp || typeof rp.id !== "string" || !rp.id || !qs || typeof qs !== "object" || Array.isArray(qs) || Object.keys(qs).length === 0) {
    return undefined;
  }
  const criteria: Record<string, string | undefined> = {};
  if (Array.isArray(rp.criteria)) {
    for (const c of rp.criteria) {
      if (c && typeof c === "object" && typeof (c as { id?: unknown }).id === "string" && typeof (c as { description?: unknown }).description === "string") {
        criteria[(c as { id: string }).id] = (c as { description: string }).description;
      }
    }
  }
  return {
    id: rp.id,
    scope: `Evaluated locally using ${rp.id}.`,
    next: `Follow official guidance from ${program.authority}.`,
    questions: qs,
    criteria,
  };
}
export async function searchLivePrograms(
  params: ProgramSearchParams = {},
  signal?: AbortSignal,
  options: { refresh?: boolean } = {},
): Promise<ProgramSearchResult> {
  if (!workspaceKey) {
    return {
      programs: [],
      total_count: 0,
      catalog_count: 0,
      facets: {
        regions: [],
        categories: [],
      },
      has_more: false,
      next_cursor: null,
    };
  }

  const headers: Record<string, string> = {
    apikey: workspaceKey,
    "Content-Type": "application/json",
  };
  if (options.refresh) headers["X-Kenri-Cache-Mode"] = "refresh";

  const response = await fetch(
    "/workspace-api/rest/v1/rpc/search_live_programs",
    {
      method: "POST",
      headers,
      body: JSON.stringify(
        buildProgramSearchParams(params),
      ),
      cache: "no-store",
      signal,
    },
  );

  if (!response.ok) {
    throw new Error(
      "Published listings are temporarily unavailable.",
    );
  }

  const result: unknown = await response.json();

  if (!isProgramSearchResult(result)) {
    throw new Error("Unexpected catalog response.");
  }

  return response.headers.get("X-Kenri-Cache") === "hit"
    ? { ...result, fromCache: true }
    : result;
}
export async function fetchLivePrograms(signal?: AbortSignal): Promise<LiveProgram[]> {
  if (!workspaceKey) return [];
  const entries: LiveProgram[] = [];
  const pageSize = 100;
  let cursor: LiveProgram | undefined;
  for (;;) {
    const query = new URLSearchParams({
      select: "id,slug,title,region,category,authority,description,source,published_at,questions_spec,rulepack_spec",
      order: "published_at.desc,id.asc",
      limit: String(pageSize),
    });
    if (cursor) {
      query.set("or", `(published_at.lt.${cursor.published_at},and(published_at.eq.${cursor.published_at},id.gt.${cursor.id}))`);
    }
    const response = await fetch(`/workspace-api/rest/v1/workspace_live_programs?${query}`, {
      headers: { apikey: workspaceKey },
      cache: "no-store",
      signal,
    });
    if (!response.ok) throw new Error("Published listings are temporarily unavailable.");
    const page: LiveProgram[] = await response.json();
    if (!Array.isArray(page)) throw new Error("Unexpected catalog response.");
    entries.push(...page.filter((item) => /^https:\/\//.test(item.source)));
    if (page.length < pageSize) return entries;
    cursor = page.at(-1);
  }
}

function findCachedProgram(idOrSlug: string): LiveProgram | null {
  if (typeof window === "undefined") return null;
  let newest: LiveProgram | null = null;
  try {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key || !key.startsWith(CATALOG_CACHE_PREFIX)) continue;
      const raw = window.localStorage.getItem(key);
      if (!raw) continue;
      const cached: unknown = JSON.parse(raw);
      if (!isCachedCatalogSearch(cached) || Date.now() - cached.accessedAt > CATALOG_CACHE_TTL_MS) continue;
      const match = cached.result.programs.find((item: unknown) =>
        isRecord(item) && (item.id === idOrSlug || item.slug === idOrSlug));
      if (match) {
        const candidate = match as unknown as LiveProgram;
        if (!newest || (candidate.live_version != null && newest.live_version != null
          ? candidate.live_version > newest.live_version
          : candidate.published_at > newest.published_at)) newest = candidate;
      }
    }
  } catch {
    // Storage may be disabled; continue with the network path.
  }
  return newest;
}

export async function fetchLiveProgramById(idOrSlug: string, signal?: AbortSignal): Promise<LiveProgram | null> {
  if (!idOrSlug) return null;
  const cached = findCachedProgram(idOrSlug);
  if (!workspaceKey) return cached;
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
  const query = new URLSearchParams({
    select: "id,slug,title,region,category,authority,description,source,published_at,questions_spec,rulepack_spec",
    limit: "1",
  });
  query.set(isUuid ? "id" : "slug", "eq." + idOrSlug);
  try {
    const response = await fetch("/workspace-api/rest/v1/workspace_live_programs?" + query.toString(), {
      headers: { apikey: workspaceKey },
      cache: "no-store",
      signal,
    });
    if (!response.ok) return cached;
    const rows: LiveProgram[] = await response.json();
    const program = rows[0] ?? null;
    return program;
  } catch {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return cached;
  }
}

const CATALOG_CACHE_PREFIX = "kenri:catalog:v1:";
const CATALOG_CACHE_LIMIT = 20;
const CATALOG_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface CachedCatalogSearch {
  accessedAt: number;
  result: ProgramSearchResult;
}

function isCachedCatalogSearch(value: unknown): value is CachedCatalogSearch {
  return (
    isRecord(value) &&
    typeof value.accessedAt === "number" &&
    Number.isSafeInteger(value.accessedAt) &&
    value.accessedAt > 0 &&
    isProgramSearchResult(value.result)
  );
}

function cachedAccessTime(storage: Storage, key: string): number {
  try {
    const raw = storage.getItem(key);
    const entry: unknown = raw ? JSON.parse(raw) : null;
    return isCachedCatalogSearch(entry) ? entry.accessedAt : 0;
  } catch {
    return 0;
  }
}

export function catalogCacheKey(params: ProgramSearchParams = {}): string {
  const normalized = buildProgramSearchParams(params);
  return `${CATALOG_CACHE_PREFIX}${JSON.stringify({
    q: normalized.query_input,
    r: normalized.region_input,
    c: normalized.category_input,
    h: normalized.has_check,
    l: normalized.page_limit,
  })}`;
}

export function saveCachedCatalogSearch(
  params: ProgramSearchParams,
  result: ProgramSearchResult,
): void {
  if (typeof window === "undefined") return;

  try {
    const storage = window.localStorage;
    const key = catalogCacheKey(params);
    const cacheKeys: string[] = [];

    for (let index = 0; index < storage.length; index += 1) {
      const existingKey = storage.key(index);
      if (existingKey?.startsWith(CATALOG_CACHE_PREFIX) && existingKey !== key) {
        cacheKeys.push(existingKey);
      }
    }

    cacheKeys.sort((left, right) => {
      return cachedAccessTime(storage, left) - cachedAccessTime(storage, right);
    });

    while (cacheKeys.length >= CATALOG_CACHE_LIMIT) {
      storage.removeItem(cacheKeys.shift()!);
    }

    const cached: CachedCatalogSearch = { accessedAt: Date.now(), result };
    const serialized = JSON.stringify({
      ...cached,
      result: { ...result, fromCache: undefined },
    });

    for (;;) {
      try {
        storage.setItem(key, serialized);
        return;
      } catch {
        const oldestKey = cacheKeys.shift();
        if (!oldestKey) return;
        storage.removeItem(oldestKey);
      }
    }
  } catch {
    // Offline caching is optional when storage is unavailable or full.
  }
}

export function loadCachedCatalogSearch(
  params: ProgramSearchParams,
): ProgramSearchResult | null {
  if (typeof window === "undefined") return null;

  try {
    const storage = window.localStorage;
    const key = catalogCacheKey(params);
    const raw = storage.getItem(key);
    if (!raw) return null;

    const parsed: unknown = JSON.parse(raw);
    if (!isCachedCatalogSearch(parsed)) {
      storage.removeItem(key);
      return null;
    }

    if (Date.now() - parsed.accessedAt > CATALOG_CACHE_TTL_MS) {
      storage.removeItem(key);
      return null;
    }

    try {
      storage.setItem(
        key,
        JSON.stringify({ ...parsed, accessedAt: Date.now() }),
      );
    } catch {
      // Return the valid cached result even when refreshing its LRU timestamp fails.
    }
    return parsed.result;
  } catch {
    return null;
  }
}
