-- Assertions for the legacy-data remediation in 20261221000000_workspace_hardening.sql.
-- Authored values must be archived, repaired rows must satisfy the constraints, and valid
-- rows must remain untouched.
do $$
declare
  rec public.workspace_proposals;
  live public.workspace_live_programs;
  repairs integer;
begin
  -- Invalid proposal: slug normalized, specs reset, original values archived.
  select * into rec from public.workspace_proposals
  where id = 'bbbbbbbb-0000-4000-8000-000000000001';
  if rec.slug <> 'bad-slug' then
    raise exception 'Legacy proposal slug was not normalized (got %)', rec.slug;
  end if;
  if rec.questions_spec <> '{}'::jsonb or rec.rulepack_spec <> '{}'::jsonb then
    raise exception 'Legacy proposal specs were not reset to the safe default';
  end if;
  if (select count(*) from public.workspace_legacy_repairs
      where table_name = 'workspace_proposals'
        and row_id = 'bbbbbbbb-0000-4000-8000-000000000001') <> 3 then
    raise exception 'Legacy proposal repairs were not fully archived';
  end if;
  if not exists (
    select 1 from public.workspace_legacy_repairs
    where table_name = 'workspace_proposals'
      and row_id = 'bbbbbbbb-0000-4000-8000-000000000001'
      and column_name = 'slug'
      and legacy_value = to_jsonb('Bad Slug!'::text)
      and repaired_value = to_jsonb('bad-slug'::text)
  ) then
    raise exception 'Legacy proposal slug original value was not preserved';
  end if;
  if not exists (
    select 1 from public.workspace_legacy_repairs
    where table_name = 'workspace_proposals'
      and row_id = 'bbbbbbbb-0000-4000-8000-000000000001'
      and column_name = 'questions_spec'
      and legacy_value = '[]'::jsonb
      and repaired_value = '{}'::jsonb
  ) then
    raise exception 'Legacy questions spec original value was not preserved';
  end if;
  if not exists (
    select 1 from public.workspace_legacy_repairs
    where table_name = 'workspace_proposals'
      and row_id = 'bbbbbbbb-0000-4000-8000-000000000001'
      and column_name = 'rulepack_spec'
      and legacy_value = '{"id":123}'::jsonb
      and repaired_value = '{}'::jsonb
  ) then
    raise exception 'Legacy rulepack spec original value was not preserved';
  end if;

  -- Oversized slug truncated and normalized; valid specs preserved untouched.
  select * into rec from public.workspace_proposals
  where id = 'bbbbbbbb-0000-4000-8000-000000000002';
  if rec.slug <> repeat('a', 80) then
    raise exception 'Legacy oversized slug was not truncated to 80 characters';
  end if;
  if rec.questions_spec <> '{"age":{"label":"Your age"}}'::jsonb
     or rec.rulepack_spec <> '{"id":"valid.rule","criteria":[]}'::jsonb then
    raise exception 'Valid legacy specs were modified';
  end if;
  if (select count(*) from public.workspace_legacy_repairs
      where table_name = 'workspace_proposals'
        and row_id = 'bbbbbbbb-0000-4000-8000-000000000002') <> 1 then
    raise exception 'Valid legacy specs were unexpectedly archived';
  end if;

  -- Slug with no usable characters receives a deterministic fallback.
  select * into rec from public.workspace_proposals
  where id = 'bbbbbbbb-0000-4000-8000-000000000003';
  if rec.slug <> 'listing-bbbbbbbb0000' then
    raise exception 'Legacy unusable slug did not receive a fallback (got %)', rec.slug;
  end if;
  if rec.questions_spec <> '{}'::jsonb or rec.rulepack_spec <> '{}'::jsonb then
    raise exception 'Malformed legacy proposal specs were not reset';
  end if;
  if (select count(*) from public.workspace_legacy_repairs
      where table_name = 'workspace_proposals'
        and row_id = 'bbbbbbbb-0000-4000-8000-000000000003') <> 3 then
    raise exception 'Malformed legacy proposal repairs were not archived';
  end if;
  if not exists (
    select 1 from public.workspace_legacy_repairs
    where table_name = 'workspace_proposals'
      and row_id = 'bbbbbbbb-0000-4000-8000-000000000003'
      and column_name = 'rulepack_spec'
      and jsonb_typeof(legacy_value) = 'object'
      and legacy_value ->> 'id' = 'valid.rule'
  ) then
    raise exception 'Malformed legacy rulepack original value was not preserved';
  end if;

  -- Invalid live program repaired while its backing proposal keeps valid data.
  select * into live from public.workspace_live_programs
  where id = 'bbbbbbbb-0000-4000-8000-000000000004';
  if live.slug <> 'live-slug' then
    raise exception 'Legacy live slug was not normalized (got %)', live.slug;
  end if;
  if live.questions_spec <> '{}'::jsonb or live.rulepack_spec <> '{}'::jsonb then
    raise exception 'Legacy live specs were not reset';
  end if;
  if (select count(*) from public.workspace_legacy_repairs
      where table_name = 'workspace_live_programs'
        and row_id = 'bbbbbbbb-0000-4000-8000-000000000004') <> 3 then
    raise exception 'Legacy live repairs were not fully archived';
  end if;
  if not exists (
    select 1 from public.workspace_legacy_repairs
    where table_name = 'workspace_live_programs'
      and row_id = 'bbbbbbbb-0000-4000-8000-000000000004'
      and column_name = 'slug'
      and legacy_value = to_jsonb('Live Slug!'::text)
      and repaired_value = to_jsonb('live-slug'::text)
  ) then
    raise exception 'Legacy live slug original value was not preserved';
  end if;

  -- Valid rows untouched and not archived.
  select * into rec from public.workspace_proposals
  where id = 'bbbbbbbb-0000-4000-8000-000000000005';
  if rec.slug <> 'valid-proposal'
     or rec.questions_spec <> '{"age":{"label":"Valid"}}'::jsonb
     or rec.rulepack_spec <> '{"id":"valid.rule","criteria":[]}'::jsonb then
    raise exception 'Valid legacy proposal was modified';
  end if;
  select * into live from public.workspace_live_programs
  where id = 'bbbbbbbb-0000-4000-8000-000000000005';
  if live.slug <> 'valid-live'
     or live.questions_spec <> '{"age":{"label":"Valid"}}'::jsonb
     or live.rulepack_spec <> '{"id":"valid.rule","criteria":[]}'::jsonb then
    raise exception 'Valid legacy live program was modified';
  end if;
  select count(*) into repairs from public.workspace_legacy_repairs
  where table_name = 'workspace_live_programs'
    and row_id = 'bbbbbbbb-0000-4000-8000-000000000005';
  if repairs <> 0 then
    raise exception 'Valid legacy rows were unexpectedly archived';
  end if;

  -- No legacy value remains outside the new constraints.
  if exists (
    select 1 from public.workspace_proposals
    where not public.workspace_slug_valid(slug)
       or not public.workspace_questions_spec_valid(questions_spec)
       or not public.workspace_rulepack_spec_valid(rulepack_spec)
  ) then
    raise exception 'Invalid proposal values remain after remediation';
  end if;
  if exists (
    select 1 from public.workspace_live_programs
    where not public.workspace_slug_valid(slug)
       or not public.workspace_questions_spec_valid(questions_spec)
       or not public.workspace_rulepack_spec_valid(rulepack_spec)
  ) then
    raise exception 'Invalid live program values remain after remediation';
  end if;

  -- All new constraints exist and are validated.
  select count(*) into repairs from pg_catalog.pg_constraint
  where conname in (
    'workspace_proposals_slug_check',
    'workspace_proposals_questions_spec_check',
    'workspace_proposals_rulepack_spec_check',
    'workspace_live_programs_slug_check',
    'workspace_live_programs_questions_spec_check',
    'workspace_live_programs_rulepack_spec_check'
  ) and convalidated;
  if repairs <> 6 then
    raise exception 'Workspace constraints are missing or not validated (found %)', repairs;
  end if;
end $$;
