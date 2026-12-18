-- 0103_hitlist_closer.sql — admins assign HitList leads to closers.
-- ADDITIVE ONLY (shared prod DB): three nullable columns, one index, one rule.
--
-- One closer per HitList lead (lib/hitlist/closers.ts): set with one click or
-- in bulk by HitList managers (hitlist.manage), shown to everyone who sees the
-- HitList, and filterable. Separate from leads.closed_by, which stays the
-- record of who actually closed the deal. The live tick on lead_hitlist (0099)
-- already carries changes to every open HitList.

alter table public.lead_hitlist add column if not exists assigned_closer_id uuid references public.profiles(id) on delete set null;
alter table public.lead_hitlist add column if not exists assigned_by uuid references public.profiles(id) on delete set null;
alter table public.lead_hitlist add column if not exists assigned_at timestamptz;

create index if not exists lead_hitlist_assigned_closer_idx on public.lead_hitlist (assigned_closer_id);

-- "A HitList lead was assigned to you": the closer it was assigned to.
insert into public.notification_rules (event_key, enabled, target_departments, target_users, target_roles, delay_minutes) values
  ('hitlist_assigned', true, '{}', '{}', '{hitlist_closer}', 0)
on conflict (event_key) do nothing;
