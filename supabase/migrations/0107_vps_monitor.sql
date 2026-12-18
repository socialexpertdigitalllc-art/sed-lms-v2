-- 0107_vps_monitor.sql — the VPS Monitor (Admin → VPS Monitor, /admin/vps):
-- live state, history, logs and a fixed set of maintenance actions for the
-- InterServer CloudPanel VPS, through the SED agent (ops/vps-agent).
-- ADDITIVE ONLY (shared prod DB): three permissions, one table, one
-- notification rule. 0106 is left for the featured-reviews branch.
--
-- Permissions (admin department only):
--   admin.vps.view    see the monitor
--   admin.vps.manage  restart/reload services, issue SSL, unban an IP
--   admin.vps.power   reboot the server, install security updates
--
-- vps_alerts: one row per problem the 5-minute check finds (lib/vps/alerts.ts).
-- An open problem has resolved_at null; at most one open row per key.

insert into public.permissions (key, name, description, category, is_sensitive) values
  ('admin.vps.view', 'View VPS Monitor', 'Server health, history, services, sites, logs and security of the VPS.', 'admin', true),
  ('admin.vps.manage', 'VPS Monitor: Restart Services, SSL & Unban IPs', 'Restart or reload a service, issue a site''s SSL certificate, unban an IP from fail2ban.', 'admin', true),
  ('admin.vps.power', 'VPS Monitor: Reboot Server & Install Updates', 'Reboot the VPS and install its security updates. Every site on it goes down during a reboot.', 'admin', true)
on conflict (key) do nothing;

insert into public.department_permissions (department_id, permission_key)
  select d.id, k.key from public.departments d
  cross join (values ('admin.vps.view'), ('admin.vps.manage'), ('admin.vps.power')) as k(key)
  where d.slug in ('admin')
on conflict do nothing;

create table if not exists public.vps_alerts (
  id uuid primary key default gen_random_uuid(),
  key text not null,
  severity text not null check (severity in ('warning', 'critical')),
  title text not null,
  body text not null default '',
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  notified_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index if not exists vps_alerts_open_key on public.vps_alerts (key) where resolved_at is null;
create index if not exists vps_alerts_recent on public.vps_alerts (first_seen desc);

alter table public.vps_alerts enable row level security;
drop policy if exists "read vps alerts" on public.vps_alerts;
create policy "read vps alerts" on public.vps_alerts for select to authenticated
  using (public.has_permission('admin.vps.view'));
-- writes: only the server (service role), from POST /api/admin/vps/check

insert into public.notification_rules (event_key, enabled, target_departments, target_users, target_roles, delay_minutes) values
  ('vps_alert', true, '{admin}', '{}', '{}', 0)
on conflict (event_key) do nothing;
