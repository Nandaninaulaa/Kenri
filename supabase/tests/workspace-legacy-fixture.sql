-- Legacy rows accepted by earlier RPCs before 20261221000000_workspace_hardening.sql.
-- Run after migrations up to 20261208000000 and before the hardening migration.
insert into auth.users (id)
values ('aaaaaaaa-0000-4000-8000-000000000001');

insert into public.workspace_members (id, display_name, role)
values ('aaaaaaaa-0000-4000-8000-000000000001', 'Legacy Author', 'contributor');

-- Invalid slug, invalid questions spec (JSON array) and malformed rulepack spec.
insert into public.workspace_proposals
  (id, author_id, slug, title, region, category, authority, description, source, evidence,
   questions_spec, rulepack_spec)
values
  ('bbbbbbbb-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000001',
   'Bad Slug!', 'Legacy invalid proposal', 'Canada', 'Housing', 'Test Authority',
   'Legacy proposal description text.', 'https://example.gov/legacy-invalid',
   'Legacy proposal evidence text.', '[]'::jsonb, '{"id":123}'::jsonb);

-- Oversized legacy slug and valid specs that must remain untouched.
insert into public.workspace_proposals
  (id, author_id, slug, title, region, category, authority, description, source, evidence,
   questions_spec, rulepack_spec)
values
  ('bbbbbbbb-0000-4000-8000-000000000002', 'aaaaaaaa-0000-4000-8000-000000000001',
   repeat('A', 81), 'Legacy long slug proposal', 'Canada', 'Housing', 'Test Authority',
   'Legacy long slug description text.', 'https://example.gov/legacy-long-slug',
   'Legacy long slug evidence text.', '{"age":{"label":"Your age"}}'::jsonb,
   '{"id":"valid.rule","criteria":[]}'::jsonb);

-- Slug with no alphanumeric characters, malformed questions object and malformed rulepack.
insert into public.workspace_proposals
  (id, author_id, slug, title, region, category, authority, description, source, evidence,
   questions_spec, rulepack_spec)
values
  ('bbbbbbbb-0000-4000-8000-000000000003', 'aaaaaaaa-0000-4000-8000-000000000001',
   '---', 'Legacy malformed proposal', 'Canada', 'Housing', 'Test Authority',
   'Legacy malformed description text.', 'https://example.gov/legacy-malformed',
   'Legacy malformed evidence text.', '{"age":"not-an-object"}'::jsonb,
   '{"id":"valid.rule","criteria":"not-an-array"}'::jsonb);

-- Proposal backing an invalid live program row.
insert into public.workspace_proposals
  (id, author_id, slug, title, region, category, authority, description, source, evidence)
values
  ('bbbbbbbb-0000-4000-8000-000000000004', 'aaaaaaaa-0000-4000-8000-000000000001',
   'live-proposal', 'Legacy live proposal', 'Canada', 'Housing', 'Test Authority',
   'Legacy live proposal description.', 'https://example.gov/legacy-live-invalid',
   'Legacy live proposal evidence.');

insert into public.workspace_live_programs
  (id, slug, title, region, category, authority, description, source,
   questions_spec, rulepack_spec)
values
  ('bbbbbbbb-0000-4000-8000-000000000004', 'Live Slug!', 'Legacy invalid live',
   'Canada', 'Housing', 'Test Authority', 'Legacy live description text.',
   'https://example.gov/legacy-live-invalid', '{"age":"not-an-object"}'::jsonb,
   '{"criteria":"not-an-array"}'::jsonb);

-- Valid proposal and live program that must not be changed or archived.
insert into public.workspace_proposals
  (id, author_id, slug, title, region, category, authority, description, source, evidence,
   questions_spec, rulepack_spec)
values
  ('bbbbbbbb-0000-4000-8000-000000000005', 'aaaaaaaa-0000-4000-8000-000000000001',
   'valid-proposal', 'Legacy valid proposal', 'Canada', 'Housing', 'Test Authority',
   'Legacy valid proposal description.', 'https://example.gov/legacy-valid-proposal',
   'Legacy valid proposal evidence.', '{"age":{"label":"Valid"}}'::jsonb,
   '{"id":"valid.rule","criteria":[]}'::jsonb);

insert into public.workspace_live_programs
  (id, slug, title, region, category, authority, description, source,
   questions_spec, rulepack_spec)
values
  ('bbbbbbbb-0000-4000-8000-000000000005', 'valid-live', 'Legacy valid live',
   'Canada', 'Housing', 'Test Authority', 'Legacy valid live description.',
   'https://example.gov/legacy-valid-proposal', '{"age":{"label":"Valid"}}'::jsonb,
   '{"id":"valid.rule","criteria":[]}'::jsonb);
