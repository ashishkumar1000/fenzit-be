import { Logger } from '@nestjs/common';
import { listCompanyMembers } from '../common/members/company-members';
import { WeeklyOffRow } from './weekly-offs-response.model';
import {
  Admin,
  internalError,
  tenantNotFoundError,
} from './attendance-rpc.helpers';

const logger = new Logger('WeeklyOffsRepository');

/**
 * Admin-client reads for the weekly-off routes (15-5). Extracted from
 * weekly-offs.service at the review so the service stays under the ~300
 * -line rule; every read carries an explicit tenant_id filter (RLS is
 * deny-by-default on these tables — the admin client is the only writer).
 */

/** users row fields the override list reads (admin client — RLS bypassed). */
interface EmployeeRow {
  id: string;
  name: string | null;
  country_code: string | null;
  phone_number: string | null;
  avatar_key: string | null;
}

/** All the tenant's default ranges (fetch-and-pick happens in the model). */
export async function readDefaults(
  admin: Admin,
  tenantId: string,
): Promise<WeeklyOffRow[]> {
  const { data, error } = await admin
    .from('attendance_weekly_off_defaults')
    .select('*')
    .eq('tenant_id', tenantId);
  if (error) {
    throw internalError('Failed to read weekly offs');
  }
  return data ?? [];
}

/**
 * Whether the owner has ever saved the everyone rule (empty days included).
 * Stamped by attendance_set_weekly_off_default; lets the app tell "cleared on
 * purpose" from "never set up" when no default row exists (R-11).
 */
export async function readWeeklyOffConfigured(
  admin: Admin,
  tenantId: string,
): Promise<boolean> {
  const { data, error } = await admin
    .from('tenants')
    .select('weekly_off_configured_at')
    .eq('id', tenantId)
    .maybeSingle();
  if (error) {
    throw internalError('Failed to read weekly-off configured flag');
  }
  if (!data) {
    throw tenantNotFoundError();
  }
  return data.weekly_off_configured_at != null;
}

/** The tenant's override ranges, optionally narrowed to one employee. */
export async function readOverrides(
  admin: Admin,
  tenantId: string,
  employeeId?: string,
): Promise<WeeklyOffRow[]> {
  let query = admin
    .from('attendance_weekly_off_overrides')
    .select('*')
    .eq('tenant_id', tenantId);
  if (employeeId) {
    query = query.eq('employee_id', employeeId);
  }
  const { data, error } = await query;
  if (error) {
    throw internalError('Failed to read weekly-off overrides');
  }
  return data ?? [];
}

/** A person's display name and the storage key of their photo (if any). */
export interface EmployeeDisplay {
  name: string;
  avatarKey: string | null;
}

/** id → display name and photo key for the override views (admin client, tenant filter). */
export async function readEmployeeNames(
  admin: Admin,
  tenantId: string,
  employeeIds: string[],
): Promise<Map<string, EmployeeDisplay>> {
  if (employeeIds.length === 0) {
    return new Map();
  }
  let rows: EmployeeRow[];
  try {
    // Display names only; a removed employee's old override still shows a name.
    rows = (
      await listCompanyMembers(admin, tenantId, {
        withJobSettings: false,
        userIds: employeeIds,
        includeRemoved: true,
      })
    ).map((m) => ({
      id: m.userId,
      name: m.name,
      country_code: m.countryCode,
      phone_number: m.phoneNumber,
      avatar_key: m.avatarKey,
    }));
  } catch (err) {
    logger.error(
      'Failed to read employee names for weekly off',
      err instanceof Error ? err.stack : String(err),
    );
    // The failure is in the members read — name the message accordingly (the
    // review: the thrown message misattributed it to the overrides table).
    throw internalError('Failed to read employee names');
  }
  const names = new Map<string, EmployeeDisplay>();
  for (const row of rows) {
    // Same display fallback as the RPCs (20260927000003): name, then the
    // reassembled E.164 number (users.phone was split long ago). The dial
    // code already carries its '+' — country_codes.dial_code is FK-enforced
    // and stores '+91', so no prefix is added here.
    names.set(row.id, {
      name:
        row.name ||
        `${row.country_code ?? ''}${row.phone_number ?? ''}` ||
        'Unknown employee',
      avatarKey: row.avatar_key,
    });
  }
  return names;
}
