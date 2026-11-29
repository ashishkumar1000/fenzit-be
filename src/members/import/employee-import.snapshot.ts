import { PoolClient } from 'pg';

/** A phone's state, as this company may see it. Never another company's id or name (privacy). */
export interface PhoneState {
  /** This company's membership for the phone, if any. */
  inThisCompany: {
    status: 'invited' | 'active' | 'removed';
    role: string;
    userId: string;
  } | null;
  /** The phone belongs to a live membership in some other company. */
  liveElsewhere: boolean;
  /** Fenzit staff account, or a disabled account. */
  blocked: 'staff' | 'disabled' | null;
}

/** Everything the validator needs about this company and the phones in the file. */
export interface ImportSnapshot {
  offices: { id: string; name: string }[];
  skills: { id: string; name: string }[];
  /** Employee codes used in this company, any status (the unique index covers removed too). */
  employeeCodes: Map<string, { userId: string; status: string }>;
  /** Phone (10 digits, India) → state. Only phones in the file are present. */
  phones: Map<string, PhoneState>;
  /** Membership user id → this company's status, for existing managers. */
  membersById: Map<string, { status: string; role: string; disabled: boolean }>;
  /** Membership user id by 10-digit phone, for managers referenced by mobile. */
  memberIdByPhone: Map<string, string>;
  /** Membership user id by UPPER-CASED employee code, for managers referenced by code. */
  memberIdByCode: Map<string, string>;
}

/**
 * Reads the company's data and the file's phones. A fixed number of queries
 * regardless of row count (plan 4 performance note).
 */
export async function loadSnapshot(
  tx: PoolClient,
  tenantId: string,
  phones: string[],
): Promise<ImportSnapshot> {
  const offices = await tx.query<{ id: string; name: string }>(
    `select id::text as id, name from public.attendance_offices
     where tenant_id = $1::uuid and archived_at is null`,
    [tenantId],
  );
  const skills = await tx.query<{ id: string; name: string }>(
    `select id::text as id, name from public.skills where is_active`,
  );
  const members = await tx.query<{
    user_id: string;
    status: string;
    role: string;
    disabled: boolean;
    phone: string;
    country_code: string;
    employee_code: string | null;
  }>(
    `select m.user_id::text as user_id, m.status, m.role, u.disabled,
            u.phone_number as phone, u.country_code, m.employee_code
       from public.memberships m
       join public.users u on u.id = m.user_id
      where m.tenant_id = $1::uuid`,
    [tenantId],
  );
  const phoneRows =
    phones.length === 0
      ? { rows: [] as PhoneRow[] }
      : await tx.query<PhoneRow>(
          `select u.phone_number as phone,
                u.id::text as user_id,
                u.platform_admin,
                u.disabled,
                exists (
                  select 1 from public.memberships m
                   where m.user_id = u.id and m.tenant_id = $2::uuid
                ) as in_this_company,
                exists (
                  select 1 from public.memberships m
                   where m.user_id = u.id and m.tenant_id <> $2::uuid
                     and m.status in ('invited', 'active')
                ) as live_elsewhere,
                (select m.status from public.memberships m
                  where m.user_id = u.id and m.tenant_id = $2::uuid) as own_status,
                (select m.role from public.memberships m
                  where m.user_id = u.id and m.tenant_id = $2::uuid) as own_role
           from public.users u
          where u.country_code = '+91' and u.phone_number = any($1::text[])`,
          [phones, tenantId],
        );

  const phoneMap = new Map<string, PhoneState>();
  for (const r of phoneRows.rows) {
    phoneMap.set(r.phone, {
      inThisCompany:
        r.in_this_company && r.own_status
          ? {
              status: r.own_status as 'invited' | 'active' | 'removed',
              role: r.own_role ?? '',
              userId: r.user_id,
            }
          : null,
      liveElsewhere: r.live_elsewhere,
      blocked: r.platform_admin ? 'staff' : r.disabled ? 'disabled' : null,
    });
  }

  const membersById = new Map<
    string,
    { status: string; role: string; disabled: boolean }
  >();
  const memberIdByPhone = new Map<string, string>();
  for (const m of members.rows) {
    membersById.set(m.user_id, {
      status: m.status,
      role: m.role,
      disabled: m.disabled,
    });
    // Only +91 numbers: the file's mobiles are Indian (the phone lookup filters the same way).
    if (m.country_code === '+91') memberIdByPhone.set(m.phone, m.user_id);
  }
  const employeeCodes = new Map<string, { userId: string; status: string }>();
  const memberIdByCode = new Map<string, string>();
  for (const m of members.rows) {
    if (m.employee_code === null) continue;
    employeeCodes.set(m.employee_code, { userId: m.user_id, status: m.status });
    // Keyed upper-case: "Reports to" codes match case-insensitively (resolveManager).
    memberIdByCode.set(m.employee_code.toUpperCase(), m.user_id);
  }

  return {
    offices: offices.rows,
    skills: skills.rows,
    employeeCodes,
    phones: phoneMap,
    membersById,
    memberIdByPhone,
    memberIdByCode,
  };
}

interface PhoneRow {
  phone: string;
  user_id: string;
  platform_admin: boolean;
  disabled: boolean;
  in_this_company: boolean;
  live_elsewhere: boolean;
  own_status: string | null;
  own_role: string | null;
}
