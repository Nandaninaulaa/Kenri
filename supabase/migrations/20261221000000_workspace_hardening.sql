-- Generalize workspace imports, make workspace events append-only, constrain dynamic
-- specification columns, and align older workspace RPCs with scalar auth.uid().

-- 1. Generalize workspace_imports beyond GOV.UK.
alter table public.workspace_imports
  add column if not exists region text,
  add column if not exists authority text,
  add column if not exists jurisdiction text;

update public.workspace_imports
set
  region = coalesce(nullif(btrim(region), ''), 'United Kingdom'),
  authority = coalesce(nullif(btrim(authority), ''), 'GOV.UK'),
  jurisdiction = coalesce(nullif(btrim(jurisdiction), ''), 'United Kingdom')
where region is null or authority is null or jurisdiction is null
   or btrim(region) = '' or btrim(authority) = '' or btrim(jurisdiction) = '';

alter table public.workspace_imports
  alter column region set not null,
  alter column authority set not null,
  alter column jurisdiction set not null,
  drop constraint if exists workspace_imports_source_check,
  add constraint workspace_imports_source_check check (
    char_length(source) <= 800 and
    source ~ '^https://[[:alnum:]][[:alnum:].-]*\.[[:alpha:]]{2,}([/?#][^[:space:][:cntrl:]]*)?$'
    and source !~ '/([?#]|$)'
  ),
  drop constraint if exists workspace_imports_region_check,
  add constraint workspace_imports_region_check check (
    char_length(btrim(region)) between 2 and 60
  ),
  drop constraint if exists workspace_imports_authority_check,
  add constraint workspace_imports_authority_check check (
    char_length(btrim(authority)) between 2 and 100
  ),
  drop constraint if exists workspace_imports_jurisdiction_check,
  add constraint workspace_imports_jurisdiction_check check (
    char_length(btrim(jurisdiction)) between 2 and 60
  );

create or replace function public.workspace_import_batch(batch jsonb) returns integer
language plpgsql set search_path = ''
as $$
declare changed integer;
begin
  if jsonb_typeof(batch) <> 'array' or jsonb_array_length(batch) not between 1 and 2000 then
    raise exception 'Invalid import batch';
  end if;
  with incoming as (
    select
      guide.source as source,
      btrim(guide.title) as title,
      btrim(guide.category) as category,
      btrim(guide.description) as description,
      coalesce(
        nullif(btrim(guide.region), ''),
        case when btrim(guide.source) ~ '^https://([a-z0-9-]+\.)?gov\.uk([/?#]|$)'
             then 'United Kingdom' end
      ) as region,
      coalesce(
        nullif(btrim(guide.authority), ''),
        case when btrim(guide.source) ~ '^https://([a-z0-9-]+\.)?gov\.uk([/?#]|$)'
             then 'GOV.UK' end
      ) as authority,
      coalesce(
        nullif(btrim(guide.jurisdiction), ''),
        case when btrim(guide.source) ~ '^https://([a-z0-9-]+\.)?gov\.uk([/?#]|$)'
             then 'United Kingdom' end
      ) as jurisdiction
    from jsonb_to_recordset(batch) as guide(
      source text, title text, category text, description text,
      region text, authority text, jurisdiction text
    )
  )
  insert into public.workspace_imports as existing
    (source, title, category, description, region, authority, jurisdiction)
  select source, title, category, description, region, authority, jurisdiction
  from incoming
  where source is not null
    and char_length(source) <= 800
    and source ~ '^https://[[:alnum:]][[:alnum:].-]*\.[[:alpha:]]{2,}([/?#][^[:space:][:cntrl:]]*)?$'
    and source !~ '/([?#]|$)'
    and char_length(title) between 3 and 150
    and char_length(category) between 2 and 60
    and char_length(description) between 15 and 700
    and region is not null and char_length(region) between 2 and 60
    and authority is not null and char_length(authority) between 2 and 100
    and jurisdiction is not null and char_length(jurisdiction) between 2 and 60
  on conflict (source) do update set
    title = excluded.title,
    category = excluded.category,
    description = excluded.description,
    region = excluded.region,
    authority = excluded.authority,
    jurisdiction = excluded.jurisdiction,
    refreshed_at = now()
  where (
    existing.title, existing.category, existing.description,
    existing.region, existing.authority, existing.jurisdiction
  ) is distinct from (
    excluded.title, excluded.category, excluded.description,
    excluded.region, excluded.authority, excluded.jurisdiction
  );
  get diagnostics changed = row_count;
  return changed;
end $$;

create or replace function public.workspace_claim_import(source_input text) returns public.workspace_proposals
language plpgsql security definer set search_path = ''
as $$
declare
  candidate public.workspace_imports;
  item public.workspace_proposals;
begin
  if public.workspace_role() is null then raise exception 'Join the workspace first'; end if;
  select * into candidate from public.workspace_imports where source = source_input for update;
  if not found or candidate.proposal_id is not null then
    raise exception 'This listing is unavailable or has already been claimed';
  end if;
  item := public.workspace_save(null, null, candidate.title, candidate.region, candidate.category, candidate.authority,
    candidate.description, candidate.source,
    'Imported from an official source in ' || candidate.jurisdiction
      || '. Confirm the official source and record coverage limits before submission.');
  update public.workspace_imports set proposal_id = item.id where source = source_input;
  return item;
end $$;

revoke execute on function public.workspace_import_batch(jsonb) from public, anon, authenticated;
revoke execute on function public.workspace_claim_import(text) from public, anon, authenticated;
grant execute on function public.workspace_claim_import(text) to authenticated;

-- 2. Make workspace_events strictly append-only.
-- The only permitted UPDATE is the narrow foreign-key ON DELETE SET NULL detach of
-- actor_id/subject_id when an Auth user is removed. Delete and truncate are always rejected.
create or replace function public.workspace_events_immutable() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if tg_op = 'UPDATE'
     and (to_jsonb(new) - 'actor_id' - 'subject_id') = (to_jsonb(old) - 'actor_id' - 'subject_id')
     and (
       new.actor_id is not distinct from old.actor_id
       or (
         old.actor_id is not null
         and new.actor_id is null
         and not exists (select 1 from public.workspace_members where id = old.actor_id)
       )
     )
     and (
       new.subject_id is not distinct from old.subject_id
       or (
         old.subject_id is not null
         and new.subject_id is null
         and not exists (select 1 from public.workspace_members where id = old.subject_id)
       )
     )
     and (new.actor_id is distinct from old.actor_id or new.subject_id is distinct from old.subject_id)
  then
    return new;
  end if;
  raise exception 'Workspace events are append-only';
end $$;

drop trigger if exists workspace_events_no_update_delete on public.workspace_events;
create trigger workspace_events_no_update_delete
  before update or delete on public.workspace_events
  for each row execute function public.workspace_events_immutable();

drop trigger if exists workspace_events_no_truncate on public.workspace_events;
create trigger workspace_events_no_truncate
  before truncate on public.workspace_events
  for each statement execute function public.workspace_events_immutable();

-- 3. Bound and validate dynamic specs and slugs on both directory tables.
-- questions_spec: JSON object, at most 16 KiB; when non-empty each entry is a question object.
-- rulepack_spec: JSON object, at most 64 KiB; optional id must be a non-empty string and
-- optional criteria must be an array.
-- slug: lowercase kebab-case, 1-80 characters.
create or replace function public.workspace_questions_spec_valid(spec jsonb) returns boolean
language sql immutable set search_path = ''
as $$
  select jsonb_typeof(spec) = 'object'
    and pg_column_size(spec) <= 16384
    and not exists (
      select 1
      from jsonb_each(spec) as entry(key, value)
      where jsonb_typeof(entry.value) <> 'object'
    )
$$;

create or replace function public.workspace_rulepack_spec_valid(spec jsonb) returns boolean
language sql immutable set search_path = ''
as $$
  select jsonb_typeof(spec) = 'object'
    and pg_column_size(spec) <= 65536
    and (
      not (spec ? 'id')
      or (
        jsonb_typeof(spec -> 'id') = 'string'
        and char_length(btrim(spec ->> 'id')) between 1 and 120
      )
    )
    and (
      not (spec ? 'criteria')
      or jsonb_typeof(spec -> 'criteria') = 'array'
    )
$$;

revoke execute on function public.workspace_questions_spec_valid(jsonb) from public, anon, authenticated;
revoke execute on function public.workspace_rulepack_spec_valid(jsonb) from public, anon, authenticated;
grant execute on function public.workspace_questions_spec_valid(jsonb) to anon, authenticated;
grant execute on function public.workspace_rulepack_spec_valid(jsonb) to anon, authenticated;

-- Legacy rows could be written by earlier RPCs that accepted arbitrary slugs and JSON specs.
-- Preserve every original value in an audit table, then repair the live columns before the new
-- constraints are validated so an upgrade never fails on existing data.
create or replace function public.workspace_slug_valid(slug text) returns boolean
language sql immutable set search_path = ''
as $$
  select slug is null
    or (
      char_length(slug) between 1 and 80
      and slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    )
$$;

create or replace function public.workspace_normalize_legacy_slug(raw text, row_id uuid) returns text
language sql immutable set search_path = ''
as $$
  select coalesce(
    nullif(
      btrim(
        left(
          btrim(regexp_replace(lower(coalesce(raw, '')), '[^a-z0-9]+', '-', 'g'), '-'),
          80
        ),
        '-'
      ),
      ''
    ),
    'listing-' || left(replace(row_id::text, '-', ''), 12)
  )
$$;

revoke execute on function public.workspace_slug_valid(text) from public, anon, authenticated;
revoke execute on function public.workspace_normalize_legacy_slug(text, uuid) from public, anon, authenticated;

create table if not exists public.workspace_legacy_repairs (
  id bigint generated always as identity primary key,
  table_name text not null,
  row_id uuid not null,
  column_name text not null,
  legacy_value jsonb,
  repaired_value jsonb,
  repair_reason text not null,
  repaired_at timestamptz not null default now(),
  unique (table_name, row_id, column_name)
);
alter table public.workspace_legacy_repairs enable row level security;
revoke all on public.workspace_legacy_repairs from public, anon, authenticated;

with legacy as (
  select id,
         slug as legacy_value,
         public.workspace_normalize_legacy_slug(slug, id) as repaired_value
  from public.workspace_proposals
  where slug is not null and not public.workspace_slug_valid(slug)
), archived as (
  insert into public.workspace_legacy_repairs
    (table_name, row_id, column_name, legacy_value, repaired_value, repair_reason)
  select 'workspace_proposals', id, 'slug',
         to_jsonb(legacy_value), to_jsonb(repaired_value),
         'Invalid legacy slug normalized to kebab-case; original value archived'
  from legacy
  on conflict (table_name, row_id, column_name) do nothing
  returning row_id
)
update public.workspace_proposals p
set slug = legacy.repaired_value
from legacy
where p.id = legacy.id;

with legacy as (
  select id, questions_spec as legacy_value
  from public.workspace_proposals
  where not public.workspace_questions_spec_valid(questions_spec)
), archived as (
  insert into public.workspace_legacy_repairs
    (table_name, row_id, column_name, legacy_value, repaired_value, repair_reason)
  select 'workspace_proposals', id, 'questions_spec',
         legacy_value, '{}'::jsonb,
         'Invalid legacy questions specification archived and reset to the safe empty default'
  from legacy
  on conflict (table_name, row_id, column_name) do nothing
  returning row_id
)
update public.workspace_proposals p
set questions_spec = '{}'::jsonb
from legacy
where p.id = legacy.id;

with legacy as (
  select id, rulepack_spec as legacy_value
  from public.workspace_proposals
  where not public.workspace_rulepack_spec_valid(rulepack_spec)
), archived as (
  insert into public.workspace_legacy_repairs
    (table_name, row_id, column_name, legacy_value, repaired_value, repair_reason)
  select 'workspace_proposals', id, 'rulepack_spec',
         legacy_value, '{}'::jsonb,
         'Invalid legacy rulepack specification archived and reset to the safe empty default'
  from legacy
  on conflict (table_name, row_id, column_name) do nothing
  returning row_id
)
update public.workspace_proposals p
set rulepack_spec = '{}'::jsonb
from legacy
where p.id = legacy.id;

with legacy as (
  select id,
         slug as legacy_value,
         public.workspace_normalize_legacy_slug(slug, id) as repaired_value
  from public.workspace_live_programs
  where slug is not null and not public.workspace_slug_valid(slug)
), archived as (
  insert into public.workspace_legacy_repairs
    (table_name, row_id, column_name, legacy_value, repaired_value, repair_reason)
  select 'workspace_live_programs', id, 'slug',
         to_jsonb(legacy_value), to_jsonb(repaired_value),
         'Invalid legacy slug normalized to kebab-case; original value archived'
  from legacy
  on conflict (table_name, row_id, column_name) do nothing
  returning row_id
)
update public.workspace_live_programs p
set slug = legacy.repaired_value
from legacy
where p.id = legacy.id;

with legacy as (
  select id, questions_spec as legacy_value
  from public.workspace_live_programs
  where not public.workspace_questions_spec_valid(questions_spec)
), archived as (
  insert into public.workspace_legacy_repairs
    (table_name, row_id, column_name, legacy_value, repaired_value, repair_reason)
  select 'workspace_live_programs', id, 'questions_spec',
         legacy_value, '{}'::jsonb,
         'Invalid legacy questions specification archived and reset to the safe empty default'
  from legacy
  on conflict (table_name, row_id, column_name) do nothing
  returning row_id
)
update public.workspace_live_programs p
set questions_spec = '{}'::jsonb
from legacy
where p.id = legacy.id;

with legacy as (
  select id, rulepack_spec as legacy_value
  from public.workspace_live_programs
  where not public.workspace_rulepack_spec_valid(rulepack_spec)
), archived as (
  insert into public.workspace_legacy_repairs
    (table_name, row_id, column_name, legacy_value, repaired_value, repair_reason)
  select 'workspace_live_programs', id, 'rulepack_spec',
         legacy_value, '{}'::jsonb,
         'Invalid legacy rulepack specification archived and reset to the safe empty default'
  from legacy
  on conflict (table_name, row_id, column_name) do nothing
  returning row_id
)
update public.workspace_live_programs p
set rulepack_spec = '{}'::jsonb
from legacy
where p.id = legacy.id;

-- Add the new constraints without validating during the initial table scan, then
-- validate them separately after legacy rows have been reconciled.
alter table public.workspace_proposals
  drop constraint if exists workspace_proposals_questions_spec_check,
  add constraint workspace_proposals_questions_spec_check check (
    public.workspace_questions_spec_valid(questions_spec)
  ) not valid;
alter table public.workspace_proposals
  validate constraint workspace_proposals_questions_spec_check;

alter table public.workspace_proposals
  drop constraint if exists workspace_proposals_rulepack_spec_check,
  add constraint workspace_proposals_rulepack_spec_check check (
    public.workspace_rulepack_spec_valid(rulepack_spec)
  ) not valid;
alter table public.workspace_proposals
  validate constraint workspace_proposals_rulepack_spec_check;

alter table public.workspace_proposals
  drop constraint if exists workspace_proposals_slug_check,
  add constraint workspace_proposals_slug_check check (
    public.workspace_slug_valid(slug)
  ) not valid;
alter table public.workspace_proposals
  validate constraint workspace_proposals_slug_check;

alter table public.workspace_live_programs
  drop constraint if exists workspace_live_programs_questions_spec_check,
  add constraint workspace_live_programs_questions_spec_check check (
    public.workspace_questions_spec_valid(questions_spec)
  ) not valid;
alter table public.workspace_live_programs
  validate constraint workspace_live_programs_questions_spec_check;

alter table public.workspace_live_programs
  drop constraint if exists workspace_live_programs_rulepack_spec_check,
  add constraint workspace_live_programs_rulepack_spec_check check (
    public.workspace_rulepack_spec_valid(rulepack_spec)
  ) not valid;
alter table public.workspace_live_programs
  validate constraint workspace_live_programs_rulepack_spec_check;

alter table public.workspace_live_programs
  drop constraint if exists workspace_live_programs_slug_check,
  add constraint workspace_live_programs_slug_check check (
    public.workspace_slug_valid(slug)
  ) not valid;
alter table public.workspace_live_programs
  validate constraint workspace_live_programs_slug_check;

-- 4. Replace remaining bare auth.uid() calls in older workspace RPCs.
create or replace function public.workspace_join() returns public.workspace_members
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  member public.workspace_members;
  name text := btrim(left(coalesce(auth.jwt()->'user_metadata'->>'user_name', ''), 80));
begin
  if actor is null then raise exception 'Sign in to join'; end if;
  insert into public.workspace_members (id, display_name)
  values (actor, coalesce(nullif(name, ''), 'Contributor'))
  on conflict (id) do nothing;
  select * into strict member from public.workspace_members where id = actor;
  return member;
end $$;

create or replace function public.workspace_start_contributing() returns public.workspace_members
language plpgsql security definer set search_path = ''
as $$
declare member public.workspace_members;
begin
  update public.workspace_members set role = 'contributor'
    where id = (select auth.uid()) and role = 'user' returning * into member;
  if found then
    insert into public.workspace_events (actor_id, subject_id, action, note)
    values (member.id, member.id, 'role_change', 'user → contributor');
  else
    select * into member from public.workspace_members where id = (select auth.uid());
    if not found then raise exception 'Join the workspace first'; end if;
  end if;
  return member;
end $$;

create or replace function public.workspace_update_profile(display_name_input text) returns public.workspace_members
language plpgsql security definer set search_path = ''
as $$
declare member public.workspace_members;
begin
  if coalesce(char_length(btrim(display_name_input)), 0) not between 1 and 80 then
    raise exception 'Enter a display name between 1 and 80 characters';
  end if;
  update public.workspace_members set display_name = btrim(display_name_input)
  where id = (select auth.uid()) returning * into member;
  if not found then raise exception 'Join the workspace first'; end if;
  return member;
end $$;

-- public.workspace_save is already hardened (including master_admin mapping and
-- trailing-slash normalization) by the 10-arg overload in
-- 20261214000000_workspace_live_revisions.sql. Do not recreate the dropped 9-arg
-- overload here, or 9-arg callers such as workspace_claim_import become ambiguous.

revoke execute on function public.workspace_join() from public, anon, authenticated;
revoke execute on function public.workspace_start_contributing() from public, anon, authenticated;
revoke execute on function public.workspace_update_profile(text) from public, anon, authenticated;
grant execute on function public.workspace_join() to authenticated;
grant execute on function public.workspace_start_contributing() to authenticated;
grant execute on function public.workspace_update_profile(text) to authenticated;

-- 5. Treat a partial pagination cursor as no cursor instead of returning an empty page.
create or replace function public.search_live_programs(
    query_input text default '',
    region_input text default '',
    category_input text default '',
    has_check boolean default false,
    page_limit integer default 9,
    cursor_published_at timestamptz default null,
    cursor_id uuid default null
)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
    with settings as (
        select
            greatest(
                1,
                least(coalesce(page_limit, 9), 100)
            ) as result_limit
    ),

       search_words as (
        select
            word,
            '%' ||
            replace(
                replace(
                    replace(word, '!', '!!'),
                    '%', '!%'
                ),
                '_', '!_'
            ) || '%' as pattern
        from regexp_split_to_table(
            lower(btrim(coalesce(query_input, ''))),
            '[[:space:]]+'
        ) as word
        where word <> ''
    ),

    first_search_word as (
        select pattern
        from search_words
        order by length(word) desc, word asc
        limit 1
    ),

    filtered as not materialized (
        select p.*
        from public.workspace_live_programs p
        where p.source like 'https://%'

        and (
            coalesce(region_input, '') = ''
            or p.region = region_input
        )

        and (
            coalesce(category_input, '') = ''
            or p.category = category_input
        )

        and (
            not coalesce(has_check, false)
            or (
                jsonb_typeof(p.rulepack_spec -> 'id') = 'string'
                and p.rulepack_spec ->> 'id' <> ''
                and jsonb_typeof(p.questions_spec) = 'object'
                and p.questions_spec <> '{}'::jsonb
            )
        )

        and (
            not exists (
                select 1 from search_words
            )
            or lower(
                p.title || ' ' ||
                p.authority || ' ' ||
                p.region || ' ' ||
                p.category || ' ' ||
                p.description
            ) like (
                select pattern
                from first_search_word
            ) escape '!'
        )

        and not exists (
            select 1
            from search_words sw
            where lower(
                p.title || ' ' ||
                p.authority || ' ' ||
                p.region || ' ' ||
                p.category || ' ' ||
                p.description
            ) not like sw.pattern escape '!'
        )
    ),

    page_candidates as (
        select f.*
        from filtered f
        where (
            -- Missing either cursor component means the cursor is incomplete;
            -- fall back to the first page instead of silently returning no rows.
            cursor_published_at is null
            or cursor_id is null
            or f.published_at < cursor_published_at
            or (
                f.published_at = cursor_published_at
                and f.id > cursor_id
            )
        )
        order by f.published_at desc, f.id asc
        limit (
            select result_limit + 1
            from settings
        )
    ),

    page_rows as (
        select *
        from page_candidates
        order by published_at desc, id asc
        limit (
            select result_limit
            from settings
        )
    ),

    last_row as (
        select published_at, id
        from page_rows
        order by published_at asc, id desc
        limit 1
    )

    select jsonb_build_object(
        'programs',
        coalesce(
            (
                select jsonb_agg(
                    to_jsonb(p)
                    order by p.published_at desc, p.id asc
                )
                from page_rows p
            ),
            '[]'::jsonb
        ),

        'total_count',
        (select count(*) from filtered),

        'catalog_count',
        (
            select count(*)
            from public.workspace_live_programs
            where source like 'https://%'
        ),

        'facets',
        jsonb_build_object(
            'regions',
            coalesce(
                (
                    select jsonb_agg(region order by region)
                    from (
                        select distinct region
                        from public.workspace_live_programs
                        where source like 'https://%'
                    ) r
                ),
                '[]'::jsonb
            ),

            'categories',
            coalesce(
                (
                    select jsonb_agg(category order by category)
                    from (
                        select distinct category
                        from public.workspace_live_programs
                        where source like 'https://%'
                    ) c
                ),
                '[]'::jsonb
            )
        ),

        'has_more',
        (
            select count(*) > (
                select result_limit from settings
            )
            from page_candidates
        ),

        'next_cursor',
        case
            when (
                select count(*) > (
                    select result_limit from settings
                )
                from page_candidates
            )
            then (
                select jsonb_build_object(
                    'published_at', published_at,
                    'id', id
                )
                from last_row
            )
            else null
        end
    );
$$;
revoke all on function public.search_live_programs(
    text,
    text,
    text,
    boolean,
    integer,
    timestamptz,
    uuid
) from public;

grant execute on function public.search_live_programs(
    text,
    text,
    text,
    boolean,
    integer,
    timestamptz,
    uuid
) to anon, authenticated;
