import { assertMayEditPay } from '../members/write-guard';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { payrollRunAdvisoryKey } from '../common/pg/advisory-keys';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { monthLabel } from '../common/month-label';
import {
  CreateOffCycleLineDto,
  REPEAT_COUNT_MESSAGE,
  RepeatedOffCycleLinesView,
} from './dto/payroll-offcycle.dto';
import { PayrollMonthStatusService } from './payroll-month-status.service';
import {
  assertAddableMonth,
  assertAmount,
  assertLabel,
  assertMonthShape,
  assertRecoveryFits,
  loadActiveEmployee,
  storedTag,
} from './offcycle-validation';
import {
  isUniqueViolation,
  LINE_COLUMNS,
  LineRow,
  toView,
} from './offcycle-rows';
import {
  assertNoRunInProgressIn,
  MAX_REPEAT_MONTHS,
  MIN_REPEAT_MONTHS,
  repeatMonths,
  summaryOf,
} from './offcycle-repeat';
import {
  internalError,
  requireTenant,
  validationError,
  writeAuditRow,
} from './payroll.helpers';

/**
 * A repeating extra payment (28-10): one independent staged line per month,
 * all created in one transaction so a failure names the month and saves
 * nothing. Only the first month must be the current salary month.
 */
@Injectable()
export class PayrollOffCycleRepeatService {
  private readonly logger = new Logger(PayrollOffCycleRepeatService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly pg: PgPoolFactory,
    private readonly monthStatus: PayrollMonthStatusService,
  ) {}

  async create(
    user: RequestUser,
    dto: CreateOffCycleLineDto,
  ): Promise<RepeatedOffCycleLinesView> {
    const tenantId = requireTenant(user);
    assertAmount(dto.amount, dto.acknowledged === true);
    assertLabel(dto.label);
    assertMonthShape(dto.month);
    const count = dto.repeatMonths;
    // The DTO already refuses this; the service never trusts a caller shape.
    if (
      count === undefined ||
      !Number.isInteger(count) ||
      count < MIN_REPEAT_MONTHS ||
      count > MAX_REPEAT_MONTHS
    ) {
      throw validationError(REPEAT_COUNT_MESSAGE);
    }
    const months = repeatMonths(dto.month, count);
    assertAddableMonth(await this.monthStatus.facts(tenantId), dto.month);
    const employee = await loadActiveEmployee(
      this.supabaseFactory.createAdmin(),
      this.logger,
      tenantId,
      dto.membershipId,
      dto.month,
    );
    const tag = storedTag(dto.amount, dto.tag);
    const label = dto.label.trim();

    const rows = await this.pg
      .withTransaction(async (tx) => {
        for (const m of months) {
          await tx.query(
            `select pg_advisory_xact_lock(hashtextextended($1::text, 0))`,
            [payrollRunAdvisoryKey(tenantId, m)],
          );
        }
        await assertMayEditPay(tx, tenantId, user, employee.userId);
        const locked = await tx.query<{ month: string }>(
          `select month from public.payroll_month_locks
            where tenant_id = $1::uuid and month = any($2::text[])
            order by month limit 1`,
          [tenantId, months],
        );
        if (locked.rows.length > 0) {
          throw new ConflictException({
            error_code: ErrorCode.PAYROLL_MONTH_LOCKED,
            message: `${monthLabel(locked.rows[0].month)} is locked.`,
          });
        }
        await assertNoRunInProgressIn(tx, tenantId, months);
        const twin = await tx.query<{ month: string }>(
          `select month from public.payroll_off_cycle_lines
            where tenant_id = $1::uuid and membership_id = $2::uuid
              and month = any($3::text[]) and lower(label) = lower(btrim($4))
            order by month limit 1`,
          [tenantId, dto.membershipId, months, label],
        );
        if (twin.rows.length > 0) {
          throw new ConflictException({
            error_code: ErrorCode.DUPLICATE_RESOURCE,
            message: `${employee.name ?? 'This employee'} already has an extra payment called "${label}" for ${monthLabel(twin.rows[0].month)}`,
          });
        }
        for (const m of months) {
          await assertRecoveryFits(tx, tenantId, dto.membershipId, m, {
            add: [{ amount: dto.amount }],
          });
        }
        const inserted = await tx.query<LineRow>(
          `with g as (select gen_random_uuid() as id)
           insert into public.payroll_off_cycle_lines
             (tenant_id, membership_id, month, label, amount, tag,
              acknowledged, created_by, repeat_group_id)
           select $1::uuid, $2::uuid, m.month, $3::text, $4::numeric, $5::text,
                  $6::boolean, $7::uuid, g.id
             from g, unnest($8::text[]) as m(month)
           returning ${LINE_COLUMNS}`,
          [
            tenantId,
            dto.membershipId,
            label,
            dto.amount.toFixed(2),
            tag,
            dto.amount < 0,
            user.userId,
            months,
          ],
        );
        if (inserted.rows.length !== months.length) {
          throw internalError('Failed to add the repeating extra payments');
        }
        return inserted.rows.sort((a, b) => a.month.localeCompare(b.month));
      })
      .catch((e: unknown) => {
        if (isUniqueViolation(e)) {
          throw new ConflictException({
            error_code: ErrorCode.DUPLICATE_RESOURCE,
            message: `${employee.name ?? 'This employee'} already has an extra payment called "${label}" in one of these months`,
          });
        }
        throw e;
      });

    const groupId = rows[0].repeat_group_id as string;
    const summary = summaryOf(rows);
    await writeAuditRow(
      this.supabaseFactory.createAdmin(),
      this.logger,
      'repeating extra payment',
      {
        actorId: user.userId,
        tenantId,
        action: 'payroll.offcycle_repeat_staged',
        targetUser: employee.userId,
        details: {
          groupId,
          label,
          amount: dto.amount,
          tag,
          acknowledged: dto.amount < 0,
          firstMonth: months[0],
          lastMonth: months[months.length - 1],
          count,
          total: Number((dto.amount * count).toFixed(2)),
        },
      },
    );
    const summaries = new Map([[groupId, summary]]);
    return { lines: rows.map((r) => toView(r, employee, summaries)) };
  }
}
