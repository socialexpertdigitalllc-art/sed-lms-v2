-- 0104_hitlist_lead_visibility.sql — "View HitList Leads".
--
-- Once a lead is on the HitList, only people with hitlist.view_leads see it:
-- not on the Leads page, the lead's own page, follow-ups, tickets, search,
-- the Assistant or anywhere else. Taken off the HitList, it is visible again
-- under the usual rules. Seeded to Admin, Closing and Tech; Sales does not
-- get it. (lib/hitlist/visibility.ts does the same for the server routes
-- that read leads with the service role.)
--
-- Changes: one permission + grants, three functions, one trigger, and the
-- leads read policy REPLACED with the 0094 rule plus one condition.
-- Rollback: re-run the policy block of 0094_leads_rls_initplan.sql.

insert into public.permissions (key, name, description, category, is_sensitive) values
  ('hitlist.view_leads', 'View HitList Leads',
   'See leads that are on the HitList, everywhere in the LMS. Without it a lead disappears for you once it is put on the HitList.',
   'hitlist', false)
on conflict (key) do nothing;

insert into public.department_permissions (department_id, permission_key)
  select d.id, 'hitlist.view_leads' from public.departments d where d.slug in ('admin', 'closing', 'tech')
on conflict do nothing;

-- The HitList leads the CALLER may not see: every HitList lead when they lack
-- hitlist.view_leads, none when they have it. Computed once per statement
-- (hashed SubPlan), like my_permission_keys() in 0094.
create or replace function public.my_hidden_lead_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select h.lead_id
  from public.lead_hitlist h
  where 'hitlist.view_leads' not in (select public.my_permission_keys());
$$;

comment on function public.my_hidden_lead_ids() is
  'HitList leads the calling user may not see (all of them without hitlist.view_leads, none with it).';

revoke all on function public.my_hidden_lead_ids() from public, anon;
grant execute on function public.my_hidden_lead_ids() to authenticated;

drop policy if exists "read leads scoped" on public.leads;
create policy "read leads scoped" on public.leads for select to authenticated
using (
  (
    'leads.view_all' in (select public.my_permission_keys())
    or agent_id = (select auth.uid())
    or agent_id in (
      select ca.agent_id from public.closer_assignments ca
      where ca.closer_id = (select auth.uid()))
  )
  and ('leads.cat_view.' || lower(replace(status, ' ', '_'))) in (select public.my_permission_keys())
  and id not in (select public.my_hidden_lead_ids())
);

-- The Dashboard keeps counting a person's HitList leads they can no longer
-- see (owner's choice, 2026-12-02): the same leads, follow-ups and tickets
-- the 0094 rule would have shown them, with nothing that identifies the lead
-- (no name, email, address; the phone cut to its area code for the region
-- filter) and ids replaced by opaque stand-ins. Empty for anyone with
-- hitlist.view_leads.
create or replace function public.my_hidden_hitlist_stats()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with keys as (
    select coalesce(array_agg(t.k), '{}') as k from public.my_permission_keys() as t(k)
  ),
  hidden as (
    select l.*
    from public.leads l, keys
    where l.deleted_at is null
      and l.id in (select public.my_hidden_lead_ids())
      and (
        'leads.view_all' = any(keys.k)
        or l.agent_id = auth.uid()
        or l.agent_id in (select ca.agent_id from public.closer_assignments ca where ca.closer_id = auth.uid())
      )
      and ('leads.cat_view.' || lower(replace(l.status, ' ', '_'))) = any(keys.k)
  ),
  phones as (
    select h.id, regexp_replace(coalesce(h.business_phone, ''), '\D', '', 'g') as d from hidden h
  )
  select jsonb_build_object(
    'leads', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', 'hidden-' || md5(h.id::text),
        'status', h.status,
        'created_at', h.created_at,
        'updated_at', h.created_at,
        'agent_id', h.agent_id,
        'price_quoted', h.price_quoted,
        'yearly_price', h.yearly_price,
        'closed_at', h.closed_at,
        'dropped_at', h.dropped_at,
        'first_touch_at', h.first_touch_at,
        'follow_up_time', h.follow_up_time,
        'site_type', h.site_type,
        'rating', h.rating,
        'fresh_or_followup', h.fresh_or_followup,
        'custom_area', h.custom_area,
        'business_phone', case
          when p.d ~ '^1[0-9]{10}$' then substr(p.d, 2, 3) || '0000000'
          when length(p.d) >= 10 then substr(p.d, 1, 3) || '0000000'
          else null end
      ))
      from hidden h join phones p on p.id = h.id
    ), '[]'::jsonb),
    'follow_ups', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', 'hidden-' || md5(f.id::text),
        'created_at', f.created_at,
        'fu_status', f.fu_status,
        'lead_id', 'hidden-' || md5(f.lead_id::text)
      ))
      from public.lead_follow_ups f where f.lead_id in (select id from hidden)
    ), '[]'::jsonb),
    'tickets', coalesce((
      select jsonb_agg(jsonb_build_object(
        'status', t.status,
        'due_date', t.due_date,
        'created_at', t.created_at,
        'resolved_at', t.resolved_at,
        'lead_id', 'hidden-' || md5(t.lead_id::text)
      ))
      from public.lead_tickets t where t.lead_id in (select id from hidden)
    ), '[]'::jsonb)
  );
$$;

comment on function public.my_hidden_hitlist_stats() is
  'Anonymous rows for the caller''s HitList leads they cannot see, so the Dashboard keeps counting them.';

revoke all on function public.my_hidden_hitlist_stats() from public, anon;
grant execute on function public.my_hidden_hitlist_stats() to authenticated;

-- A lead going onto (or off) the HitList changes who can see it: tick every
-- open leads store (topic lms:leads, as a "leads" change) so its count check
-- drops (or fetches) the lead straight away. Carries no lead data.
create or replace function public.broadcast_hitlist_visibility_tick()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  begin
    perform realtime.send(
      jsonb_build_object('table', 'leads', 'op', 'HITLIST'),
      'changed',
      'lms:leads',
      false
    );
  exception when others then
    null;
  end;
  return null;
end;
$$;

revoke all on function public.broadcast_hitlist_visibility_tick() from public, anon, authenticated;

drop trigger if exists trg_lead_hitlist_visibility_tick on public.lead_hitlist;
create trigger trg_lead_hitlist_visibility_tick
  after insert or delete on public.lead_hitlist
  for each statement execute function public.broadcast_hitlist_visibility_tick();
