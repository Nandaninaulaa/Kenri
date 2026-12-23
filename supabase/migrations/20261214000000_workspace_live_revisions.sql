-- Support in-place revision drafts and atomic updates for published workspace listings (#170).

alter table public.workspace_live_programs
  add column if not exists live_version integer not null default 1 check (live_version >= 1);

alter table public.workspace_proposals
  add column if not exists revises_live_program_id uuid references public.workspace_live_programs(id) on delete set null,
  add column if not exists base_live_version integer check (base_live_version is null or base_live_version >= 1);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'workspace_proposals_revision_requires_base_version'
      and conrelid = 'public.workspace_proposals'::regclass
  ) then
    alter table public.workspace_proposals
      add constraint workspace_proposals_revision_requires_base_version
      check (revises_live_program_id is null or base_live_version is not null);
  end if;
end $$;

create index if not exists workspace_proposals_revises_live
  on public.workspace_proposals (revises_live_program_id, updated_at desc)
  where revises_live_program_id is not null;

drop function if exists public.workspace_save(uuid, integer, text, text, text, text, text, text, text);

create function public.workspace_save(
  proposal uuid, expected_version integer, title_input text, region_input text,
  category_input text, authority_input text, description_input text, source_input text, evidence_input text,
  revises_live_program_id_input uuid default null
) returns public.workspace_proposals
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  actor_role text;
  normalized_source text := regexp_replace(btrim(source_input), '^([^?#]*?)/+([?#].*)?$', '\1\2');
  existing public.workspace_proposals;
  target_live public.workspace_live_programs;
  has_target_live boolean := false;
  item public.workspace_proposals;
begin
  select case role when 'master_admin' then 'admin' when 'user' then null else role end
    into actor_role from public.workspace_members where id = actor for share;
  if actor_role is null then raise exception 'Join the workspace first'; end if;

  if proposal is null then
    if revises_live_program_id_input is not null then
      select * into target_live
        from public.workspace_live_programs
        where id = revises_live_program_id_input
        for share;
      if not found then
        raise exception 'Live listing not found';
      end if;
      has_target_live := true;
    end if;

    insert into public.workspace_proposals (
      author_id, revises_live_program_id, base_live_version,
      slug, title, region, category, authority, description, source, evidence,
      questions_spec, rulepack_spec
    )
    values (
      actor,
      case when has_target_live then target_live.id else null end,
      case when has_target_live then target_live.live_version else null end,
      case when has_target_live then target_live.slug else null end,
      btrim(title_input), btrim(region_input), btrim(category_input), btrim(authority_input),
      btrim(description_input), normalized_source, btrim(evidence_input),
      case when has_target_live then coalesce(target_live.questions_spec, '{}'::jsonb) else '{}'::jsonb end,
      case when has_target_live then coalesce(target_live.rulepack_spec, '{}'::jsonb) else '{}'::jsonb end
    )
    returning * into item;
  else
    select * into existing from public.workspace_proposals where id = proposal for update;
    if not found or existing.author_id is distinct from actor
      or existing.status not in ('draft', 'changes_requested')
      or existing.version is distinct from expected_version then
      raise exception 'This proposal cannot be edited or its version has changed';
    end if;
    if revises_live_program_id_input is not null
      and revises_live_program_id_input is distinct from existing.revises_live_program_id then
      raise exception 'Cannot change the target live listing of an existing proposal';
    end if;
    if existing.base_live_version is not null and existing.revises_live_program_id is null then
      raise exception 'The target live listing is no longer published';
    end if;

    update public.workspace_proposals
      set title = btrim(title_input), region = btrim(region_input), category = btrim(category_input),
          authority = btrim(authority_input), description = btrim(description_input), source = normalized_source,
          evidence = btrim(evidence_input), version = version + 1, updated_at = now()
      where id = proposal
      returning * into item;
  end if;
  return item;
end $$;

drop function if exists public.workspace_save_spec(uuid, integer, text, text, text, text, text, text, text, text, jsonb, jsonb);

create function public.workspace_save_spec(
  proposal uuid, expected_version integer, title_input text, region_input text,
  category_input text, authority_input text, description_input text, source_input text, evidence_input text,
  slug_input text default null,
  questions_input jsonb default '{}'::jsonb,
  rulepack_input jsonb default '{}'::jsonb,
  revises_live_program_id_input uuid default null
) returns public.workspace_proposals
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  actor_role text;
  normalized_source text := regexp_replace(btrim(source_input), '^([^?#]*?)/+([?#].*)?$', '\1\2');
  clean_slug text := nullif(btrim(coalesce(slug_input, '')), '');
  existing public.workspace_proposals;
  target_live public.workspace_live_programs;
  has_target_live boolean := false;
  item public.workspace_proposals;
begin
  select case role when 'master_admin' then 'admin' when 'user' then null else role end
    into actor_role from public.workspace_members where id = actor for share;
  if actor_role is null then raise exception 'Join the workspace first'; end if;

  if proposal is null then
    if revises_live_program_id_input is not null then
      select * into target_live
        from public.workspace_live_programs
        where id = revises_live_program_id_input
        for share;
      if not found then
        raise exception 'Live listing not found';
      end if;
      has_target_live := true;
    end if;

    insert into public.workspace_proposals (
      author_id, revises_live_program_id, base_live_version,
      slug, title, region, category, authority, description, source, evidence, questions_spec, rulepack_spec
    )
    values (
      actor,
      case when has_target_live then target_live.id else null end,
      case when has_target_live then target_live.live_version else null end,
      clean_slug, btrim(title_input), btrim(region_input), btrim(category_input), btrim(authority_input),
      btrim(description_input), normalized_source, btrim(evidence_input),
      coalesce(questions_input, '{}'::jsonb), coalesce(rulepack_input, '{}'::jsonb)
    )
    returning * into item;
  else
    select * into existing from public.workspace_proposals where id = proposal for update;
    if not found or existing.author_id is distinct from actor
      or existing.status not in ('draft', 'changes_requested')
      or existing.version is distinct from expected_version then
      raise exception 'This proposal cannot be edited or its version has changed';
    end if;
    if revises_live_program_id_input is not null
      and revises_live_program_id_input is distinct from existing.revises_live_program_id then
      raise exception 'Cannot change the target live listing of an existing proposal';
    end if;
    if existing.base_live_version is not null and existing.revises_live_program_id is null then
      raise exception 'The target live listing is no longer published';
    end if;

    update public.workspace_proposals
      set slug = clean_slug,
          title = btrim(title_input), region = btrim(region_input), category = btrim(category_input),
          authority = btrim(authority_input), description = btrim(description_input), source = normalized_source,
          evidence = btrim(evidence_input),
          questions_spec = coalesce(questions_input, '{}'::jsonb),
          rulepack_spec = coalesce(rulepack_input, '{}'::jsonb),
          version = version + 1, updated_at = now()
      where id = proposal
      returning * into item;
  end if;
  return item;
end $$;

create or replace function public.workspace_transition(proposal uuid, expected_version integer, action_input text, note_input text default '')
returns public.workspace_proposals
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  actor_actual_role text;
  actor_role text;
  item public.workspace_proposals;
  live_row public.workspace_live_programs;
  live_id uuid;
  next_status text;
  review_note text := coalesce(btrim(note_input), '');
begin
  select role, case role when 'master_admin' then 'admin' when 'user' then null else role end
    into actor_actual_role, actor_role from public.workspace_members where id = actor for share;
  if actor_role is null then raise exception 'Join the workspace first'; end if;
  if char_length(review_note) > 1000 then raise exception 'The note is too long'; end if;

  if action_input = 'withdraw' then
    -- Acquire the live row lock before any proposal row locks so concurrent withdrawals serialize without deadlocking.
    select * into item from public.workspace_proposals where id = proposal;
    if not found or item.version is distinct from expected_version then
      raise exception 'Proposal unavailable or version changed';
    end if;
    if actor_role not in ('moderator', 'admin') or item.status <> 'published' then
      raise exception 'Only a moderator or admin can withdraw a published listing';
    end if;
    if char_length(review_note) < 10 then raise exception 'Add a withdrawal reason of at least 10 characters'; end if;

    live_id := coalesce(item.revises_live_program_id, item.id);
    select * into live_row from public.workspace_live_programs where id = live_id for update;
    if not found then
      raise exception 'This listing is no longer live';
    end if;

    select * into item from public.workspace_proposals where id = proposal for update;
    if not found or item.version is distinct from expected_version or item.status <> 'published' then
      raise exception 'Proposal unavailable or version changed';
    end if;

    update public.workspace_proposals
      set status = 'withdrawn', updated_at = now(), version = version + 1
      where (id = live_id or revises_live_program_id = live_id)
        and id <> item.id
        and status = 'published';
    delete from public.workspace_live_programs where id = live_id;
    next_status := 'withdrawn';
  else
    select * into item from public.workspace_proposals where id = proposal for update;
    if not found or item.version is distinct from expected_version then
      raise exception 'Proposal unavailable or version changed';
    end if;

    case action_input
      when 'submit' then
        if item.author_id is distinct from actor or item.status not in ('draft', 'changes_requested') then
          raise exception 'Only the owner can submit a draft or a returned proposal';
        end if;
        if item.base_live_version is not null and item.revises_live_program_id is null then
          raise exception 'The target live listing is no longer published';
        end if;
        next_status := 'submitted';
      when 'approve', 'request_changes' then
        if actor_role not in ('moderator', 'reviewer', 'admin')
          or (item.author_id = actor and actor_actual_role <> 'master_admin')
          or (item.status <> 'submitted' and not (item.status = 'approved' and action_input = 'request_changes')) then
          raise exception 'An independent reviewer or moderator must review a submission';
        end if;
        if action_input = 'approve' and item.base_live_version is not null and item.revises_live_program_id is null then
          raise exception 'The target live listing is no longer published';
        end if;
        if char_length(review_note) < 10 then raise exception 'Add a review note of at least 10 characters'; end if;
        next_status := case when action_input = 'approve' then 'approved' else 'changes_requested' end;
      when 'publish' then
        if actor_role <> 'admin' or item.status <> 'approved' then
          raise exception 'Only an admin can publish an approved proposal';
        end if;
        if item.base_live_version is not null then
          if item.revises_live_program_id is null then
            raise exception 'The target live listing is no longer published';
          end if;
          select * into live_row from public.workspace_live_programs
            where id = item.revises_live_program_id for update;
          if not found then
            raise exception 'The target live listing is no longer published';
          end if;
          if live_row.live_version is distinct from item.base_live_version then
            raise exception 'This revision is stale because the live listing was updated since it was drafted';
          end if;
          update public.workspace_live_programs
            set slug = item.slug,
                title = item.title,
                region = item.region,
                category = item.category,
                authority = item.authority,
                description = item.description,
                source = item.source,
                questions_spec = item.questions_spec,
                rulepack_spec = item.rulepack_spec,
                live_version = live_row.live_version + 1,
                published_at = now()
            where id = live_row.id;
        else
          insert into public.workspace_live_programs (id, slug, title, region, category, authority, description, source, questions_spec, rulepack_spec)
          values (item.id, item.slug, item.title, item.region, item.category, item.authority, item.description, item.source, item.questions_spec, item.rulepack_spec);
        end if;
        next_status := 'published';
      else raise exception 'Unknown workflow action';
    end case;
  end if;

  update public.workspace_proposals
    set status = next_status, updated_at = now(), version = version + 1
    where id = proposal returning * into item;
  insert into public.workspace_events (proposal_id, actor_id, action, note) values (item.id, actor, action_input, review_note);
  return item;
end $$;

revoke all on function public.workspace_save(uuid, integer, text, text, text, text, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.workspace_save(uuid, integer, text, text, text, text, text, text, text, uuid) to authenticated;

revoke all on function public.workspace_save_spec(uuid, integer, text, text, text, text, text, text, text, text, jsonb, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.workspace_save_spec(uuid, integer, text, text, text, text, text, text, text, text, jsonb, jsonb, uuid) to authenticated;
