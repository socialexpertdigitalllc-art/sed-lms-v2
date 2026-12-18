-- 0108_mcp.sql — the LMS MCP: Claude Code and the Claude app connect to the
-- LMS (/api/mcp), read its data and make changes as the hidden "Claude (MCP)"
-- admin account, on behalf of the Tech member who signed in.
-- ADDITIVE ONLY (shared prod DB): one permission, two columns, four tables,
-- two triggers, one read-only role and three functions.
--
-- Design: docs/superpowers/specs/2026-11-19-lms-mcp-design.md
-- Runbook: docs/sops/claude-mcp.md

-- Give up rather than hold the app up behind a long-running query; run it again.
set local lock_timeout = '5s';

-- 1. The permission. Not granted to anyone here: it is given person by person
--    (or to the Tech department), and only inside Tech (see the triggers).
insert into public.permissions (key, name, description, category, is_sensitive) values
  ('mcp.access', 'Connect Claude (MCP)', 'Connect Claude to the LMS. Claude can then read everything and make any change on this person''s behalf. Tech department members only.', 'assistant', true)
on conflict (key) do nothing;

-- 2. Columns.
-- The Claude (MCP) account is a system account: kept out of people lists.
alter table public.profiles add column if not exists is_system boolean not null default false;

-- Who an action was made for, when the Claude account made it.
alter table public.assistant_actions
  add column if not exists on_behalf_of uuid references public.profiles(id) on delete set null;

alter table public.assistant_actions drop constraint if exists assistant_actions_source_check;
alter table public.assistant_actions add constraint assistant_actions_source_check
  check (source in ('chat', 'telegram', 'whatsapp', 'rule', 'suggestion', 'recipe', 'scheduler', 'mcp'));

-- 3. Sign-in and audit tables. Service role only: RLS is on with no policies.
create table if not exists public.mcp_clients (
  client_id text primary key,
  kind text not null check (kind in ('cimd', 'dcr', 'preregistered')),
  name text,
  redirect_uris text[] not null,
  secret_hash text,
  auth_method text not null default 'none' check (auth_method in ('none', 'client_secret_post', 'client_secret_basic')),
  metadata_fetched_at timestamptz,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

create table if not exists public.mcp_auth_codes (
  code_hash text primary key,
  client_id text not null references public.mcp_clients(client_id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  resource text not null,
  scope text not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

-- One row per token pair; a refresh adds a row to the same family.
create table if not exists public.mcp_tokens (
  id uuid primary key default gen_random_uuid(),
  family_id uuid not null,
  user_id uuid not null references public.profiles(id) on delete cascade,
  client_id text not null references public.mcp_clients(client_id) on delete cascade,
  access_hash text not null unique,
  refresh_hash text not null unique,
  scope text not null default 'lms',
  access_expires_at timestamptz not null,
  refresh_expires_at timestamptz not null,
  rotated_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists mcp_tokens_family_idx on public.mcp_tokens (family_id);
create index if not exists mcp_tokens_live_user_idx on public.mcp_tokens (user_id) where revoked_at is null;

-- Every tool call: who asked, what, and (for write_table) the rows as they were.
create table if not exists public.mcp_audit (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles(id) on delete set null,
  token_id uuid,
  tool text not null,
  args jsonb,
  ok boolean not null,
  summary text,
  duration_ms integer,
  table_name text,
  record_ids text[],
  action_id uuid,
  before_rows jsonb,
  created_at timestamptz not null default now()
);
create index if not exists mcp_audit_recent_idx on public.mcp_audit (created_at desc);
create index if not exists mcp_audit_user_idx on public.mcp_audit (user_id, created_at desc);

alter table public.mcp_clients enable row level security;
alter table public.mcp_auth_codes enable row level security;
alter table public.mcp_tokens enable row level security;
alter table public.mcp_audit enable row level security;
revoke all on public.mcp_clients, public.mcp_auth_codes, public.mcp_tokens, public.mcp_audit from anon, authenticated;
grant all on public.mcp_clients, public.mcp_auth_codes, public.mcp_tokens, public.mcp_audit to service_role;

-- Admin -> Claude (MCP) refreshes itself when a call is written down (0099).
create or replace trigger trg_mcp_audit_live_tick
  after insert or update or delete on public.mcp_audit
  for each statement execute function public.broadcast_table_tick();

-- 4. Only Tech can hold mcp.access, whatever path the grant takes.
create or replace function public.mcp_override_tech_only() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.permission_key = 'mcp.access' and new.is_granted and not exists (
    select 1 from public.department_members m
    join public.departments d on d.id = m.department_id
    where m.user_id = new.user_id and d.slug = 'tech'
  ) then
    raise exception 'Connect Claude (MCP) can only be given to members of the Tech department.' using errcode = '23514';
  end if;
  return new;
end $$;

create or replace function public.mcp_department_tech_only() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.permission_key = 'mcp.access' and not exists (
    select 1 from public.departments d where d.id = new.department_id and d.slug = 'tech'
  ) then
    raise exception 'Connect Claude (MCP) can only be given to members of the Tech department.' using errcode = '23514';
  end if;
  return new;
end $$;

revoke all on function public.mcp_override_tech_only() from public, anon, authenticated;
revoke all on function public.mcp_department_tech_only() from public, anon, authenticated;

drop trigger if exists mcp_override_tech_only on public.user_permission_overrides;
create trigger mcp_override_tech_only before insert or update on public.user_permission_overrides
  for each row execute function public.mcp_override_tech_only();

drop trigger if exists mcp_department_tech_only on public.department_permissions;
create trigger mcp_department_tech_only before insert or update on public.department_permissions
  for each row execute function public.mcp_department_tech_only();

-- 5. Read-only SQL (the run_sql tool). mcp_reader can SELECT every table except
--    the mcp_* ones, and never a secret column. It cannot log in or write.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'mcp_reader') then
    create role mcp_reader nologin bypassrls;
  end if;
end $$;
grant mcp_reader to postgres with set true;

-- Re-run after adding a table or a secret column:
--   select public.mcp_refresh_reader_grants();
-- Keep the rule in step with lib/mcp/secrets.ts.
create or replace function public.mcp_refresh_reader_grants() returns void
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  secret constant text := 'password|secret|(^|_)token$|api_?key|access_key|encrypted|claim_id|_hash$';
begin
  execute 'grant usage on schema public to mcp_reader';
  for t in
    select c.oid, c.relname,
      bool_or(s.is_secret) as has_secret,
      string_agg(format('%I', a.attname), ', ' order by a.attnum) filter (where not s.is_secret) as open_columns
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    cross join lateral (select a.attname::text ~* secret
      or (c.relname = 'push_subscriptions' and a.attname in ('p256dh', 'auth', 'endpoint'))
      or (c.relname = 'assistant_link_codes' and a.attname = 'code')
      or (c.relname = 'app_settings' and a.attname = 'push_vapid') as is_secret) s
    where n.nspname = 'public' and c.relkind in ('r', 'p')
    group by c.oid, c.relname
  loop
    execute format('revoke all on public.%I from mcp_reader', t.relname);
    continue when t.relname like 'mcp\_%';
    if not t.has_secret then
      execute format('grant select on public.%I to mcp_reader', t.relname);
    elsif t.open_columns is not null then
      execute format('grant select (%s) on public.%I to mcp_reader', t.open_columns, t.relname);
    end if;
  end loop;
end $$;
revoke all on function public.mcp_refresh_reader_grants() from public, anon, authenticated;
grant execute on function public.mcp_refresh_reader_grants() to service_role;

-- The tables, their columns and links, for list_tables and describe_table.
create or replace function public.mcp_table_catalog() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'name', c.relname,
    'approx_rows', greatest(c.reltuples, 0)::bigint,
    'columns', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'name', a.attname,
        'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
        'nullable', not a.attnotnull
      ) order by a.attnum), '[]'::jsonb)
      from pg_catalog.pg_attribute a
      where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    ),
    'foreign_keys', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'column', a.attname,
        'references', rc.relname || '.' || ra.attname
      ) order by a.attnum), '[]'::jsonb)
      from pg_catalog.pg_constraint k
      join pg_catalog.pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
      join pg_catalog.pg_class rc on rc.oid = k.confrelid
      join pg_catalog.pg_attribute ra on ra.attrelid = k.confrelid and ra.attnum = k.confkey[1]
      where k.conrelid = c.oid and k.contype = 'f' and array_length(k.conkey, 1) = 1
    )
  ) order by c.relname), '[]'::jsonb)
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p')
$$;
revoke all on function public.mcp_table_catalog() from public, anon, authenticated;
grant execute on function public.mcp_table_catalog() to service_role;

-- One read-only query, run as mcp_reader. PostgREST applies the function's
-- statement_timeout to the whole call.
create or replace function public.mcp_run_sql(query text) returns jsonb
language plpgsql security definer set search_path = public set statement_timeout = '10s' as $$
declare
  q text := regexp_replace(query, '[;[:space:]]+$', '');
  found jsonb;
  cut boolean := false;
begin
  if q = '' then
    raise exception 'The query is empty.' using errcode = '22023';
  end if;
  if position(';' in q) > 0 then
    raise exception 'One statement only: the query can''t contain a semicolon.' using errcode = '22023';
  end if;
  -- These reach past the query: settings and locks outlive it on the shared
  -- connection, and the rest run or spell out text this check can't see.
  if q ~* '(set_config|current_setting|pg_(try_)?advisory|_to_xml|u&["''])' then
    raise exception 'The query uses a function that isn''t allowed here.' using errcode = '22023';
  end if;
  -- The API keeps the request's headers, and so the service key, in settings
  -- any role can read. Gone before the query runs.
  perform set_config(s, '{}', true) from unnest(array['request.headers', 'request.cookies', 'request.jwt.claims']) s;
  perform set_config(s, '', true) from unnest(array['request.jwt', 'request.jwt.claim.role', 'request.jwt.claim.sub', 'request.jwt.claim.email']) s;
  perform set_config('transaction_read_only', 'on', true);
  -- The newline keeps a trailing "--" comment from swallowing the wrapper.
  execute 'select coalesce(jsonb_agg(to_jsonb(mcp_row)), ''[]''::jsonb) from (select * from (' || q || E'\n) mcp_inner limit 1001) mcp_row' into found;
  if jsonb_array_length(found) > 1000 then
    found := found - 1000;
    cut := true;
  end if;
  return jsonb_build_object('rows', found, 'truncated', cut);
end $$;
revoke all on function public.mcp_run_sql(text) from public, anon, authenticated;
grant execute on function public.mcp_run_sql(text) to service_role;

-- The owner is who a SECURITY DEFINER function runs as. Handing it over needs
-- CREATE on the schema for a moment.
grant create on schema public to mcp_reader;
alter function public.mcp_run_sql(text) owner to mcp_reader;
revoke create on schema public from mcp_reader;

select public.mcp_refresh_reader_grants();
