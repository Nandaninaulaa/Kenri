import assert from "node:assert/strict";
import test from "node:test";

test("published directory resumes at the last row even if an earlier row is withdrawn", async (context) => {
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_fixture";
  const { fetchLivePrograms } = await import("../src/lib/cloud-programs.ts");
  const publishedAt = "2026-12-06T12:00:00+00:00";
  const rows = Array.from({ length: 101 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    published_at: publishedAt,
    source: `https://example.gov/guide-${index}`,
  }));
  const requests = context.mock.method(globalThis, "fetch", async (input) => {
    const query = new URL(input, "https://kenri.example").searchParams;
    assert.equal(query.get("order"), "published_at.desc,id.asc");
    assert.equal(query.has("offset"), false);
    if (!query.has("or")) {
      const firstPage = rows.slice(0, 100);
      rows.shift();
      return Response.json(firstPage);
    }
    const boundary = rows[98];
    assert.equal(query.get("or"), `(published_at.lt.${publishedAt},and(published_at.eq.${publishedAt},id.gt.${boundary.id}))`);
    return Response.json(rows.filter(({ id }) => id > boundary.id));
  });

  const listings = await fetchLivePrograms();
  assert.equal(requests.mock.callCount(), 2);
  assert.equal(listings.at(-1).id, rows.at(-1).id);
  assert.equal(new Set(listings.map(({ id }) => id)).size, 101);
});
test("catalog search maps filters and cursor to RPC parameters", async () => {
  const { buildProgramSearchParams } =
    await import("../src/lib/cloud-programs.ts");

  const cursor = {
    id: "00000000-0000-4000-8000-000000000001",
    published_at: "2026-12-08T00:00:00Z",
  };

  assert.deepEqual(
    buildProgramSearchParams({
      query: " scholarship ",
      region: "India",
      category: "Education",
      hasCheck: true,
      limit: 9,
      cursor,
    }),
    {
      query_input: "scholarship",
      region_input: "India",
      category_input: "Education",
      has_check: true,
      page_limit: 9,
      cursor_published_at: cursor.published_at,
      cursor_id: cursor.id,
    },
  );
});
test("catalog search bounds requested page sizes", async () => {
  const { buildProgramSearchParams } =
    await import("../src/lib/cloud-programs.ts");

  assert.equal(
    buildProgramSearchParams().page_limit,
    9,
  );

  assert.equal(
    buildProgramSearchParams({ limit: 1000 }).page_limit,
    100,
  );

  assert.equal(
    buildProgramSearchParams({ limit: -5 }).page_limit,
    1,
  );
});
test("catalog search requests a single server-side page", async (context) => {
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY =
    "sb_publishable_fixture";

  const { searchLivePrograms } =
    await import("../src/lib/cloud-programs.ts");

  const controller = new AbortController();

  const fixture = {
    programs: [],
    total_count: 0,
    catalog_count: 10000,
    facets: {
      regions: ["India", "Canada"],
      categories: ["Education", "Housing"],
    },
    has_more: false,
    next_cursor: null,
  };

  const requests = context.mock.method(
    globalThis,
    "fetch",
    async (input, options) => {
      assert.equal(
        input,
        "/workspace-api/rest/v1/rpc/search_live_programs",
      );

      assert.equal(options.method, "POST");
      assert.equal(options.cache, "no-store");
      assert.equal(options.signal, controller.signal);

      assert.equal(
        options.headers.apikey,
        "sb_publishable_fixture",
      );

      const body = JSON.parse(options.body);

      assert.equal(body.query_input, "scholarship");
      assert.equal(body.region_input, "India");
      assert.equal(body.page_limit, 9);
      assert.equal(body.cursor_id, null);

      return Response.json(fixture);
    },
  );

  const result = await searchLivePrograms(
    {
      query: "scholarship",
      region: "India",
      limit: 9,
    },
    controller.signal,
  );

  assert.deepEqual(result, fixture);
  assert.equal(requests.mock.callCount(), 1);
});
test("catalog search rejects malformed RPC responses", async (context) => {
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY =
    "sb_publishable_fixture";

  const { searchLivePrograms } =
    await import("../src/lib/cloud-programs.ts");

  context.mock.method(
    globalThis,
    "fetch",
    async () => Response.json({ programs: null }),
  );

  await assert.rejects(
    searchLivePrograms(),
    /Unexpected catalog response/,
  );
});

test("catalog search exposes cached-response provenance and can force a network refresh", async (context) => {
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY =
    "sb_publishable_fixture";

  const { searchLivePrograms } =
    await import("../src/lib/cloud-programs.ts");
  const fixture = {
    programs: [],
    total_count: 0,
    catalog_count: 0,
    facets: { regions: [], categories: [] },
    has_more: false,
    next_cursor: null,
  };
  const requests = context.mock.method(
    globalThis,
    "fetch",
    async (_input, options) => {
      if (options.headers["X-Kenri-Cache-Mode"] === "refresh") {
        return Response.json(fixture);
      }
      return Response.json(fixture, {
        headers: { "X-Kenri-Cache": "hit" },
      });
    },
  );

  const cached = await searchLivePrograms();
  assert.equal(cached.fromCache, true);

  const refreshed = await searchLivePrograms({}, undefined, {
    refresh: true,
  });
  assert.equal(refreshed.fromCache, undefined);
  assert.equal(
    requests.mock.calls[1].arguments[1].headers["X-Kenri-Cache-Mode"],
    "refresh",
  );
});

test("program detail URL preserves the catalog return filters", async () => {
  const { programDetailHref, catalogReturnHref } =
    await import("../src/lib/cloud-programs.ts");

  const returnTo = catalogReturnHref({
    query: "scholarship",
    region: "Karnataka",
    category: "Education",
    checksOnly: true,
  });

  const detailUrl = new URL(
    programDetailHref("program-123", returnTo),
    "https://kenri.example",
  );

  assert.equal(detailUrl.searchParams.get("id"), "program-123");
  assert.equal(
    detailUrl.searchParams.get("returnTo"),
    "/?q=scholarship&region=Karnataka&support=Education&private=1#browse",
  );
});