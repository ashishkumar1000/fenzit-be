import { assertMayEditPay } from '../members/write-guard';
import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { ErrorCode } from '../common/enums/error-code.enum';
import { isMonthKey } from './effective-dating';
import { PayrollLockService } from './payroll-lock.service';
import { moneyText } from './formula';
import {
  internalError,
  requireTenant,
  validationError,
  writeAuditRow,
} from './payroll.helpers';
import {
  PayrollRunOverrideListView,
  PayrollRunOverrideView,
  PutPayrollRunOverrideDto,
} from './dto/payroll-run.dto';

/** Ids per lookup (keeps the URL short). */
const ID_CHUNK = 100;

/** memberships.user_id is a uuid column: a malformed id is the caller's
 *  mistake (422), not a database failure (500). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface MembershipProbe {
  id: string;
}

interface OverrideRow {
  month: string;
  field: string;
  /** numeric(18,2): a JS number on this driver, text on some. */
  amount: number | string;
  updated_at: string;
}

/**
 * The per-employee, per-period run override (CAP-6): the admin replaces a
 * computed amount behind an employer-liability acknowledgment. The override
 * survives unlocked re-runs of its period; a locked month refuses new
 * overrides (the override could never take effect — the locked month cannot
 * re-run). Zero database functions.
 */
@Injectable()
export class PayrollRunOverrideService {
  private readonly logger = new Logger(PayrollRunOverrideService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly lockService: PayrollLockService,
  ) {}

  private readonly FIELDS = ['pf_employee', 'esi_employee', 'tds'] as const;

  /** The month's overrides, with the employee's name for the review list.
   *  Optional filters narrow it to one employee and/or one amount type — the
   *  dialog's selection check reuses this endpoint instead of a second one. */
  async list(
    user: RequestUser,
    month: string,
    filters: { userId?: string; field?: string } = {},
  ): Promise<PayrollRunOverrideListView> {
    const tenantId = requireTenant(user);
    if (!isMonthKey(month)) {
      throw validationError('month must be a real month written as YYYY-MM');
    }
    if (
      filters.field !== undefined &&
      !(this.FIELDS as readonly string[]).includes(filters.field)
    ) {
      throw validationError('field must be pf_employee, esi_employee or tds');
    }
    if (filters.userId !== undefined && !UUID.test(filters.userId)) {
      throw validationError('userId must be a valid employee id');
    }
    const admin = this.supabaseFactory.createAdmin();
    let membershipId: string | undefined;
    if (filters.userId !== undefined) {
      const { data: membership, error: memberError } = await admin
        .from('memberships')
        .select('id')
        .eq('tenant_id', tenantId)
        .eq('user_id', filters.userId)
        .maybeSingle<MembershipProbe>();
      if (memberError) {
        this.logger.error('Failed to read the membership for the override:', {
          error: memberError,
        });
        throw internalError('Failed to load the run overrides');
      }
      // A foreign or unknown id reads as "no override", never another
      // tenant's row.
      if (!membership) return { month, overrides: [] };
      membershipId = membership.id;
    }
    let query = admin
      .from('payroll_run_overrides')
      .select('membership_id, field, amount, updated_at')
      .eq('tenant_id', tenantId)
      .eq('month', month);
    if (membershipId !== undefined) {
      query = query.eq('membership_id', membershipId);
    }
    if (filters.field !== undefined) {
      query = query.eq('field', filters.field);
    }
    const { data, error } = await query.order('updated_at', {
      ascending: false,
    });
    if (error) {
      this.logger.error('Failed to list the run overrides:', { error });
      throw internalError('Failed to load the run overrides');
    }
    const rows = (data ?? []) as Array<{
      membership_id: string;
      field: string;
      amount: string;
      updated_at: string;
    }>;
    if (rows.length === 0) return { month, overrides: [] };

    // The override row carries the membership id; the review list needs the
    // person. Two batched reads, not one per row.
    const membershipIds = [...new Set(rows.map((r) => r.membership_id))];
    const memberOf = new Map<
      string,
      { userId: string; employeeCode: string | null }
    >();
    for (let i = 0; i < membershipIds.length; i += ID_CHUNK) {
      const { data: members, error: memberError } = await admin
        .from('memberships')
        .select('id, user_id, employee_code')
        .eq('tenant_id', tenantId)
        .in('id', membershipIds.slice(i, i + ID_CHUNK));
      if (memberError) {
        this.logger.error('Failed to read the override members:', {
          error: memberError,
        });
        throw internalError('Failed to load the run overrides');
      }
      for (const m of (members ?? []) as Array<{
        id: string;
        user_id: string;
        employee_code: string | null;
      }>) {
        memberOf.set(m.id, {
          userId: m.user_id,
          employeeCode: m.employee_code,
        });
      }
    }
    const userIds = [...new Set([...memberOf.values()].map((m) => m.userId))];
    const nameOf = new Map<string, string>();
    for (let i = 0; i < userIds.length; i += ID_CHUNK) {
      const { data: users, error: userError } = await admin
        .from('users')
        .select('id, name')
        .in('id', userIds.slice(i, i + ID_CHUNK));
      if (userError) {
        this.logger.error('Failed to read the override employees:', {
          error: userError,
        });
        throw internalError('Failed to load the run overrides');
      }
      for (const u of (users ?? []) as Array<{
        id: string;
        name: string | null;
      }>) {
        nameOf.set(u.id, u.name?.trim() || 'Unnamed employee');
      }
    }
    const fieldOrder: Record<string, number> = {
      pf_employee: 0,
      esi_employee: 1,
      tds: 2,
    };
    return {
      month,
      overrides: rows
        .filter((row) => memberOf.has(row.membership_id))
        .map((row) => {
          // The filter above guarantees a membership, so this is never a
          // vanished person.
          const member = memberOf.get(row.membership_id)!;
          return {
            userId: member.userId,
            employeeName: nameOf.get(member.userId) ?? 'Unnamed employee',
            employeeCode: member.employeeCode,
            field: row.field,
            amount: moneyText(Number(row.amount)),
            updatedAt: row.updated_at,
          };
        })
        .sort(
          (a, b) =>
            a.employeeName.localeCompare(b.employeeName) ||
            (fieldOrder[a.field] ?? 9) - (fieldOrder[b.field] ?? 9),
        ),
    };
  }

  /** Remove one override: the month's calculation returns to the company
   *  rule. Idempotent — clearing an override that is already gone is fine.
   *  Activity is not required: a stale override for someone who has left is
   *  exactly the case worth clearing. */
  async clear(
    user: RequestUser,
    targetUserId: string,
    month: string,
    field: string,
  ): Promise<void> {
    const tenantId = requireTenant(user);
    if (!isMonthKey(month)) {
      throw validationError('month must be a real month written as YYYY-MM');
    }
    if (!(this.FIELDS as readonly string[]).includes(field)) {
      throw validationError('field must be pf_employee, esi_employee or tds');
    }
    if (await this.lockService.isLocked(tenantId, month)) {
      throw new ConflictException({
        error_code: ErrorCode.PAYROLL_MONTH_LOCKED,
        message: `${month} is locked for payroll — its payslip amounts can no longer be changed`,
      });
    }
    const admin = this.supabaseFactory.createAdmin();
    const { data: membership, error: memberError } = await admin
      .from('memberships')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('user_id', targetUserId)
      .maybeSingle<MembershipProbe>();
    if (memberError) {
      this.logger.error('Failed to read the membership for the override:', {
        error: memberError,
      });
      throw internalError('Failed to remove the run override');
    }
    if (!membership) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'No member with that id in your company',
      });
    }
    await assertMayEditPay(admin, tenantId, user, targetUserId, {
      requireActive: false,
    });
    const { data: removed, error } = await admin
      .from('payroll_run_overrides')
      .delete()
      .eq('tenant_id', tenantId)
      .eq('membership_id', membership.id)
      .eq('month', month)
      .eq('field', field)
      .select('membership_id');
    if (error) {
      this.logger.error('Failed to remove the run override:', { error });
      throw internalError('Failed to remove the run override');
    }
    // Nothing removed: the override was already gone (or never existed), so
    // there is no change to record.
    if ((removed ?? []).length === 0) return;
    await writeAuditRow(admin, this.logger, 'run override', {
      actorId: user.userId,
      tenantId,
      action: 'payroll.run_override_cleared',
      targetUser: targetUserId,
      details: { month, field },
    });
  }

  async save(
    user: RequestUser,
    targetUserId: string,
    dto: PutPayrollRunOverrideDto,
  ): Promise<PayrollRunOverrideView> {
    const tenantId = requireTenant(user);
    if (!isMonthKey(dto.month)) {
      throw validationError('month must be a real month written as YYYY-MM');
    }
    if (!(this.FIELDS as readonly string[]).includes(dto.field)) {
      throw validationError('field must be pf_employee, esi_employee or tds');
    }
    if (dto.acknowledgedLiability !== true) {
      throw validationError(
        'an override needs the employer-liability acknowledgment — the run pays this amount and the employer carries the statutory exposure',
      );
    }
    // A locked month cannot re-run, so an override written now could never
    // take effect — refuse it instead of accepting a silently dead write.
    if (await this.lockService.isLocked(tenantId, dto.month)) {
      throw new ConflictException({
        error_code: ErrorCode.PAYROLL_MONTH_LOCKED,
        message: `${dto.month} is locked for payroll — its payslip amounts can no longer be overridden`,
      });
    }
    const admin = this.supabaseFactory.createAdmin();

    const { data: membership, error: memberError } = await admin
      .from('memberships')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('user_id', targetUserId)
      .maybeSingle<MembershipProbe>();
    if (memberError) {
      this.logger.error('Failed to read the membership for the override:', {
        error: memberError,
      });
      throw internalError('Failed to save the run override');
    }
    if (!membership) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'No member with that id in your company',
      });
    }

    await assertMayEditPay(admin, tenantId, user, targetUserId, {
      requireActive: true,
    });
    const amount = moneyText(Number(dto.amount));
    const { data: row, error } = await admin
      .from('payroll_run_overrides')
      .upsert(
        {
          tenant_id: tenantId,
          membership_id: membership.id,
          month: dto.month,
          field: dto.field,
          amount,
          acknowledged: true,
          created_by: user.userId,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'tenant_id,membership_id,month,field' },
      )
      .select('month, field, amount, updated_at')
      .single<OverrideRow>();
    if (error) {
      this.logger.error('Failed to save the run override:', { error });
      throw internalError('Failed to save the run override');
    }

    await writeAuditRow(admin, this.logger, 'run override', {
      actorId: user.userId,
      tenantId,
      action: 'payroll.run_override_set',
      targetUser: targetUserId,
      details: { month: dto.month, field: dto.field, amount },
    });
    return {
      month: row.month,
      field: row.field,
      // numeric(18,2) comes back as a JS number — the view is money text.
      amount: moneyText(Number(row.amount)),
      updatedAt: row.updated_at,
    };
  }
}
