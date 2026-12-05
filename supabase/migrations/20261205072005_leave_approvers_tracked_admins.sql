-- Plan 28-20: everyone active except the owner is tracked, so leave routing
-- has a second shape. This is the SQL twin of `resolveLeaveRouteWithTree`
-- (src/attendance/approval-routing.ts); the TS walk stays the source of truth.
--
--   * Subject is an admin or viewer (never the owner): walk up manager_id to
--     the nearest ACTIVE, enabled member who is not the actor, skipping
--     inactive links. Nobody reachable -> the active, enabled owner. Owner
--     disabled or absent -> NULL (unresolved, the request waits). A loop or a
--     chain past the cap -> NULL. The old "admin decides their own filing"
--     branch (empty array) is gone: nobody decides their own request.
--   * Any other subject (an employee) keeps today's walk, except that a
--     company_admin node is the top of the chain (admins now carry manager
--     pointers; jobs and employee leave still treat an admin as unassigned),
--     then the fallback of every active, enabled admin except the actor.
--
-- The pending-leave digest (attendance_run_reminders) and the unresolved
-- warning both call this function, so they follow it without a text patch.

create or replace function public.attendance_leave_approvers(
  p_tenant_id    uuid,
  p_requester_id uuid,
  p_actor_id     uuid
)
returns uuid[]
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  -- Mirrors MAX_HIERARCHY_DEPTH + 1 in src/common/members/hierarchy.ts.
  v_max_steps       constant integer := 21;
  v_subject         public.memberships%rowtype;
  v_current         uuid;
  v_member          public.memberships%rowtype;
  v_member_disabled boolean;
  v_owner           uuid;
  v_tracked         boolean;
  -- Seeded with the subject, like approval-routing.ts: a chain that climbs
  -- back to them resolves to nobody.
  v_seen            uuid[] := array[p_requester_id];
  v_steps           integer := 0;
begin
  select * into v_subject
    from public.memberships
   where tenant_id = p_tenant_id
     and user_id = p_requester_id;
  if not found then
    return null; -- corrupt: no membership at all
  end if;

  v_tracked := not v_subject.is_owner and v_subject.role <> 'employee';

  v_current := v_subject.manager_id;
  while v_current is not null loop
    v_steps := v_steps + 1;
    if v_steps > v_max_steps or v_current = any (v_seen) then
      return null; -- corrupt loop or a chain past the cap
    end if;
    v_seen := v_seen || v_current;

    select * into v_member
      from public.memberships
     where tenant_id = p_tenant_id
       and user_id = v_current;
    if not found then
      exit; -- the chain leaves the company
    end if;

    select u.disabled into v_member_disabled
      from public.users u
     where u.id = v_current;

    if coalesce(v_member_disabled, true) is false
       and v_member.status = 'active'
       and v_current <> p_actor_id then
      return array[v_current];
    end if;

    if v_tracked then
      v_current := v_member.manager_id; -- climb past an inactive link
    else
      -- Employee walk: an unassigned member or an admin is the top.
      if v_member.manager_id is null or v_member.role = 'company_admin' then
        exit;
      end if;
      v_current := v_member.manager_id;
    end if;
  end loop;

  if v_tracked then
    -- Terminal step: the active, enabled owner, else nobody (the request waits).
    select m.user_id into v_owner
      from public.memberships m
      join public.users u on u.id = m.user_id
     where m.tenant_id = p_tenant_id
       and m.is_owner
       and m.status = 'active'
       and not u.disabled
     limit 1;
    return case when v_owner is null then null else array[v_owner] end;
  end if;

  -- Fallback (D12): every active, enabled admin except the actor (D14). No
  -- admin left answers NULL (unresolved).
  return (
    select array_agg(m.user_id order by m.user_id)
      from public.memberships m
      join public.users u on u.id = m.user_id
     where m.tenant_id = p_tenant_id
       and m.role = 'company_admin'
       and m.status = 'active'
       and not u.disabled
       and m.user_id <> p_actor_id
  );
end;
$$;

comment on function public.attendance_leave_approvers(uuid, uuid, uuid) is
  'Plan 28-20: the resolved approver set of one pending leave request. NULL = unresolved (nobody decides). Mirrors resolveLeaveRouteWithTree in src/attendance/approval-routing.ts (the owner, who may also decide a tracked subject, is not part of the set).';

revoke all on function public.attendance_leave_approvers(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.attendance_leave_approvers(uuid, uuid, uuid)
  to service_role;
