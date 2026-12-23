\set ON_ERROR_STOP on

begin;

-- Create valid proposal fixtures before inserting live programs.
insert into public.workspace_proposals (
    id,
    title,
    region,
    category,
    authority,
    description,
    source,
    evidence,
    status,
    questions_spec,
    rulepack_spec
)
select
    (
        '30000000-0000-4000-8000-' ||
        lpad(n::text, 12, '0')
    )::uuid,

    case
        when n % 3 = 0 then 'Merit Scholarship ' || n
        when n % 3 = 1 then 'Housing Assistance ' || n
        else 'Healthcare Benefit ' || n
    end,

    case
        when n % 2 = 0 then 'India'
        else 'Canada'
    end,

    case
        when n % 3 = 0 then 'Education'
        when n % 3 = 1 then 'Housing'
        else 'Health'
    end,

    'Test Authority',
    'Synthetic program description for directory testing.',
    'https://example.gov/directory-test/' || n,
    'Synthetic official source evidence for testing.',
    'published',

    case
        when n % 3 = 0 then
            '{"age":{"label":"Your age"}}'::jsonb
        else '{}'::jsonb
    end,

    case
        when n % 3 = 0 then
            '{"id":"test.scholarship"}'::jsonb
        else '{}'::jsonb
    end

from generate_series(1, 120) as n;


-- Publish synthetic fixture records.
insert into public.workspace_live_programs (
    id,
    title,
    region,
    category,
    authority,
    description,
    source,
    published_at,
    questions_spec,
    rulepack_spec
)
select
    id,
    title,
    region,
    category,
    authority,
    description,
    source,
    '2026-12-08T00:00:00Z'::timestamptz,
    questions_spec,
    rulepack_spec
from public.workspace_proposals
where source like 'https://example.gov/directory-test/%';


-- Create an unpublished proposal.
insert into public.workspace_proposals (
    title,
    region,
    category,
    authority,
    description,
    source,
    evidence,
    status
)
values (
    'Hidden Private Draft',
    'India',
    'Education',
    'Test Authority',
    'This draft must never appear in public search.',
    'https://example.gov/private-draft',
    'Synthetic private proposal evidence.',
    'draft'
);
do $$
declare
    result jsonb;
begin
    -- Default page size
    result := public.search_live_programs();

    if jsonb_array_length(result -> 'programs')
        is distinct from 9 then
        raise exception 'Incorrect default page size';
    end if;

    if result ->> 'total_count' is distinct from '120' then
        raise exception 'Incorrect total catalog count';
    end if;

    raise notice 'PASS: default pagination';


    -- Case-insensitive partial-word search
    result := public.search_live_programs(
        query_input => 'SCHOLAR'
    );

    if result ->> 'total_count' is distinct from '40' then
        raise exception 'Case-insensitive search failed';
    end if;

    raise notice 'PASS: case-insensitive partial search';


    -- Multiple search terms
    result := public.search_live_programs(
        query_input => 'merit india'
    );

    if result ->> 'total_count' is distinct from '20' then
        raise exception 'Multi-word search failed';
    end if;

    raise notice 'PASS: multi-word search';


    -- Region filter
    result := public.search_live_programs(
        region_input => 'India'
    );

    if result ->> 'total_count' is distinct from '60' then
        raise exception 'Region filtering failed';
    end if;

    raise notice 'PASS: region filter';


    -- Category filter
    result := public.search_live_programs(
        category_input => 'Education'
    );

    if result ->> 'total_count' is distinct from '40' then
        raise exception 'Category filtering failed';
    end if;

    raise notice 'PASS: category filter';


    -- Private eligibility checks
    result := public.search_live_programs(
        has_check => true
    );

    if result ->> 'total_count' is distinct from '40' then
        raise exception 'Private check filtering failed';
    end if;

    raise notice 'PASS: private check filter';


    -- Combined filters
    result := public.search_live_programs(
        query_input => 'scholar',
        region_input => 'India',
        category_input => 'Education',
        has_check => true
    );

    if result ->> 'total_count' is distinct from '20' then
        raise exception 'Combined filtering failed';
    end if;

    raise notice 'PASS: combined filters';


    -- Empty results
    result := public.search_live_programs(
        query_input => 'nonexistent-program'
    );

    if result ->> 'total_count' is distinct from '0'
        or jsonb_array_length(result -> 'programs')
            is distinct from 0
        or result ->> 'has_more' is distinct from 'false'
        or result -> 'next_cursor'
            is distinct from 'null'::jsonb then
        raise exception 'Empty results are incorrect';
    end if;

    raise notice 'PASS: empty search results';


    -- Maximum page size
    result := public.search_live_programs(
        page_limit => 10000
    );

    if jsonb_array_length(result -> 'programs')
        is distinct from 100 then
        raise exception 'Maximum page limit failed';
    end if;

    raise notice 'PASS: maximum page limit';


    -- Minimum page size
    result := public.search_live_programs(
        page_limit => -10
    );

    if jsonb_array_length(result -> 'programs')
        is distinct from 1 then
        raise exception 'Minimum page limit failed';
    end if;

    raise notice 'PASS: minimum page limit';

end;
$$;
do $$
declare
    result jsonb;
    item jsonb;
    cursor_time timestamptz := null;
    cursor_uuid uuid := null;
    seen_ids uuid[] := array[]::uuid[];
    program_id uuid;
    page_number integer := 0;
begin

    loop
        page_number := page_number + 1;

        if page_number > 20 then
            raise exception 'Pagination did not terminate';
        end if;

        result := public.search_live_programs(
            page_limit => 9,
            cursor_published_at => cursor_time,
            cursor_id => cursor_uuid
        );

        for item in
            select value
            from jsonb_array_elements(result -> 'programs')
        loop
            program_id := (item ->> 'id')::uuid;

            if program_id = any(seen_ids) then
                raise exception
                    'Duplicate program returned: %',
                    program_id;
            end if;

            if cardinality(seen_ids) > 0
                and program_id <= seen_ids[cardinality(seen_ids)]
            then
                raise exception 'Unexpected UUID ordering';
            end if;

            seen_ids := array_append(
                seen_ids,
                program_id
            );
        end loop;

        exit when result ->> 'has_more' = 'false';

        cursor_time :=
            (result -> 'next_cursor' ->> 'published_at')::timestamptz;

        cursor_uuid :=
            (result -> 'next_cursor' ->> 'id')::uuid;

        if cursor_time is null or cursor_uuid is null then
            raise exception 'Missing next cursor';
        end if;

    end loop;

    if cardinality(seen_ids) <> 120 then
        raise exception
            'Expected 120 unique programs, received %',
            cardinality(seen_ids);
    end if;

    if page_number <> 14 then
        raise exception 'Unexpected number of pages';
    end if;

    raise notice
        'PASS: cursor pagination returned % unique programs across % pages',
        cardinality(seen_ids),
        page_number;

end;
$$;
do $$
declare
    result jsonb;
    term text;
begin
    -- Special characters must not act as SQL wildcards.
    foreach term in array array['%', '_', '!']
    loop
        result := public.search_live_programs(
            query_input => term
        );

        if result ->> 'total_count'
            is distinct from '0' then
            raise exception
                'Literal character search failed: %',
                term;
        end if;
    end loop;

    raise notice 'PASS: literal wildcard escaping';


    -- Verify facets remain available on filtered pages.
    result := public.search_live_programs(
        region_input => 'India',
        category_input => 'Education',
        page_limit => 1
    );

    if not (
        result -> 'facets' -> 'regions'
        @> '["India","Canada"]'::jsonb
    ) then
        raise exception 'Region facets are incomplete';
    end if;

    if not (
        result -> 'facets' -> 'categories'
        @> '["Education","Housing","Health"]'::jsonb
    ) then
        raise exception 'Category facets are incomplete';
    end if;

    raise notice 'PASS: catalog facets';


    declare
        full_result jsonb := public.search_live_programs();
        partial_time_result jsonb;
        partial_id_result jsonb;
    begin
        -- Use a timestamp earlier than every fixture timestamp so an incorrect
        -- timestamp-only filter cannot accidentally return the full first page.
        partial_time_result := public.search_live_programs(
            cursor_published_at => '2026-12-07T00:00:00Z'
        );

        partial_id_result := public.search_live_programs(
            cursor_id => '30000000-0000-4000-8000-000000000001'
        );

        if partial_time_result is distinct from full_result
            or partial_id_result is distinct from full_result then
            raise exception 'Incomplete cursor did not fall back to the first page';
        end if;

        raise notice 'PASS: partial cursor fallback';
    end;

end;
$$;
set local role anon;

do $$
declare
    result jsonb;
begin

    result := public.search_live_programs();

    if result ->> 'total_count' is distinct from '120' then
        raise exception 'Anonymous catalog access failed';
    end if;

    raise notice 'PASS: anonymous RPC access';


    result := public.search_live_programs(
        query_input => 'Hidden Private Draft'
    );

    if result ->> 'total_count' is distinct from '0' then
        raise exception 'Unpublished proposal exposed';
    end if;

    raise notice 'PASS: unpublished proposal isolation';


    begin
        perform 1 from public.workspace_proposals;

        raise exception 'Anonymous user can read proposals';

    exception
        when insufficient_privilege then null;
    end;

    raise notice 'PASS: proposal permissions preserved';

end;
$$;

reset role;

set local role authenticated;

do $$
declare
    result jsonb;
begin
    result := public.search_live_programs();

    if result ->> 'total_count' is distinct from '120' then
        raise exception 'Authenticated catalog access failed';
    end if;

    raise notice 'PASS: authenticated RPC access';
end;
$$;

reset role;

-- Remove all synthetic test data.
rollback;