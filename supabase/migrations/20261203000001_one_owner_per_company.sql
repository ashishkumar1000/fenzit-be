-- Story 28-2 (2026-12-03): every company has exactly one owner.
--
-- The owner is a company admin who can never be removed, deactivated or have
-- their role changed through the product (epic 28, SR4). Only the owner locks
-- salary (story 28-4). There is no hand-over in the product: Fenzit support
-- moves the owner by hand, clearing the old row before marking the new one
-- (the unique index is not deferrable), in one transaction:
--
--   update public.memberships set is_owner = false where tenant_id = '<company>' and is_owner;
--   update public.memberships set is_owner = true  where tenant_id = '<company>' and user_id = '<new owner>';
--
-- The new owner must already be an active company admin (the check below).

alter table public.memberships
  add column is_owner boolean not null default false;

-- Backfill: the creator while they are still an active, enabled company
-- admin; otherwise the earliest such admin (the story 24-8 ranking). A
-- company with no active admin gets no owner.
with ranked as (
  select m.id,
         row_number() over (
           partition by m.tenant_id
           order by (m.user_id = t.created_by) desc, m.created_at, m.user_id
         ) as priority
    from public.memberships m
    join public.users u on u.id = m.user_id
    join public.tenants t on t.id = m.tenant_id
   where m.role = 'company_admin'
     and m.status = 'active'
     and not u.disabled
)
update public.memberships m
   set is_owner = true
  from ranked r
 where r.id = m.id
   and r.priority = 1;

-- The database refuses demoting, deactivating or removing the owner, and a
-- second owner. The API answers first with a plain 409 (OWNER_PROTECTED).
alter table public.memberships
  add constraint memberships_owner_is_active_admin
  check (not is_owner or (role = 'company_admin' and status = 'active'));

create unique index memberships_one_owner_per_company
  on public.memberships (tenant_id)
  where is_owner;

comment on column public.memberships.is_owner is
  'The company owner (story 28-2): one per company, always an active company admin, never removed, deactivated or demoted through the product. Only the owner locks salary (story 28-4). Fenzit support changes it by hand.';

-- A new company: its creator is the owner. Same signature and body as
-- 20261020000003 (patched by 20261020000007); the only change is is_owner in
-- the membership insert.
create or replace function public.setup_tenant_for_owner(
  p_user_id      uuid,
  p_company_name text,
  p_gstin        text,
  p_address      text,
  p_state_code   text,
  p_upi_vpa      text
)
returns table(id uuid, created_by uuid, company_name text, gstin text, address text, state_code text, upi_vpa text, created_at timestamp with time zone, updated_at timestamp with time zone, inserted boolean)
language plpgsql
security definer
set search_path to ''
as $function$
#variable_conflict use_column
declare
  v_user       public.users%rowtype;
  v_member     public.memberships%rowtype;
  v_tenant_id  uuid;
  v_inserted   boolean := false;
begin
  -- Lock the person's row so two setups by the same person cannot interleave.
  select * into v_user from public.users u where u.id = p_user_id for update;
  if not found then
    raise exception 'user % not found', p_user_id
      using errcode = 'PT404', hint = 'RESOURCE_NOT_FOUND';
  end if;
  if v_user.disabled or v_user.platform_admin then
    raise exception 'this account cannot create a company'
      using errcode = 'PT403', hint = 'FORBIDDEN';
  end if;

  select * into v_member
    from public.memberships m
   where m.user_id = p_user_id and m.status <> 'removed';

  if found then
    if v_member.role <> 'company_admin' or v_member.status <> 'active' then
      raise exception 'this person already belongs to a company'
        using errcode = 'PT409', hint = 'DUPLICATE_RESOURCE';
    end if;
    v_tenant_id := v_member.tenant_id;
    update public.tenants t
       set company_name = p_company_name,
           gstin        = coalesce(p_gstin, t.gstin),
           address      = coalesce(p_address, t.address),
           state_code   = p_state_code,
           upi_vpa      = coalesce(p_upi_vpa, t.upi_vpa),
           updated_at   = now()
     where t.id = v_tenant_id;
  else
    insert into public.tenants (created_by, company_name, gstin, address, state_code, upi_vpa)
    values (p_user_id, p_company_name, p_gstin, p_address, p_state_code, p_upi_vpa)
    returning tenants.id into v_tenant_id;

    -- The employee code is filled in by the memberships trigger. The creator
    -- is the company owner (story 28-2).
    insert into public.memberships (user_id, tenant_id, role, status, is_owner)
    values (p_user_id, v_tenant_id, 'company_admin', 'active', true);
    v_inserted := true;
  end if;

  return query
    select t.id, t.created_by, t.company_name, t.gstin, t.address, t.state_code,
           t.upi_vpa, t.created_at, t.updated_at, v_inserted
      from public.tenants t
     where t.id = v_tenant_id;
end $function$;

revoke all on function public.setup_tenant_for_owner(uuid, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.setup_tenant_for_owner(uuid, text, text, text, text, text) to service_role;
