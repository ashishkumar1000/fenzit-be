import { Injectable, Logger } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  internalError,
  requireTenant,
  validationError,
  writeAuditRow,
} from './payroll.helpers';
import {
  DIVISOR_CONVENTIONS,
  DivisorConvention,
  PayrollSettingsView,
} from './dto/payroll-settings.dto';

export const DEFAULT_DIVISOR: DivisorConvention = 'fixed-26';

interface SettingsRow {
  divisor_convention: string;
  first_salary_month: string | null;
  updated_at: string;
}

/**
 * The company's payroll settings (28-3): the wage divisor (one setting, no
 * history, every change audited with old and new values) and the first
 * salary month (saved by the first run, never moved). An absent row reads as
 * the defaults. Plain table reads and writes, zero database functions.
 */
@Injectable()
export class PayrollSettingsService {
  private readonly logger = new Logger(PayrollSettingsService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly pg: PgPoolFactory,
  ) {}

  /** The settings for one company; an absent row reads as the defaults. */
  async read(tenantId: string): Promise<PayrollSettingsView> {
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('payroll_settings')
      .select('divisor_convention, first_salary_month, updated_at')
      .eq('tenant_id', tenantId)
      .maybeSingle<SettingsRow>();
    if (error) {
      this.logger.error('Failed to read the payroll settings:', { error });
      throw internalError('Failed to load the payroll settings');
    }
    return {
      divisorConvention: (data?.divisor_convention ??
        DEFAULT_DIVISOR) as DivisorConvention,
      firstSalaryMonth: data?.first_salary_month ?? null,
      updatedAt: data?.updated_at ?? null,
    };
  }

  get(user: RequestUser): Promise<PayrollSettingsView> {
    return this.read(requireTenant(user));
  }

  /** Save the divisor. Saving the current value writes and audits nothing. */
  async saveDivisor(
    user: RequestUser,
    divisorConvention: string,
  ): Promise<PayrollSettingsView> {
    const tenantId = requireTenant(user);
    if (!DIVISOR_CONVENTIONS.includes(divisorConvention as DivisorConvention)) {
      throw validationError(
        `divisorConvention must be one of ${DIVISOR_CONVENTIONS.join(', ')}`,
      );
    }

    // The row lock makes the audited "old" value exact under concurrent
    // saves: the second save reads the first save's value.
    let previous: string;
    try {
      previous = await this.pg.withTransaction(async (tx) => {
        await tx.query(
          `insert into public.payroll_settings (tenant_id)
           values ($1::uuid)
           on conflict (tenant_id) do nothing`,
          [tenantId],
        );
        const current = await tx.query<{ divisor_convention: string }>(
          `select divisor_convention from public.payroll_settings
            where tenant_id = $1::uuid
            for update`,
          [tenantId],
        );
        const old = current.rows[0]?.divisor_convention ?? DEFAULT_DIVISOR;
        if (old !== divisorConvention) {
          await tx.query(
            `update public.payroll_settings
                set divisor_convention = $2, updated_at = now(),
                    updated_by = $3::uuid
              where tenant_id = $1::uuid`,
            [tenantId, divisorConvention, user.userId],
          );
        }
        return old;
      });
    } catch (error) {
      this.logger.error('Failed to save the payroll settings:', { error });
      throw internalError('Failed to save the payroll settings');
    }

    if (previous !== divisorConvention) {
      await writeAuditRow(
        this.supabaseFactory.createAdmin(),
        this.logger,
        'divisor',
        {
          actorId: user.userId,
          tenantId,
          action: 'payroll.divisor_saved',
          targetUser: null,
          details: { old: previous, new: divisorConvention },
        },
      );
    }
    return this.read(tenantId);
  }

  /**
   * Save the first salary month unless one is already saved; it never
   * moves. Returns the stored value (the earlier one if a concurrent first
   * run won).
   */
  async claimFirstSalaryMonth(
    tenantId: string,
    month: string,
  ): Promise<string> {
    try {
      const res = await this.pg.withTransaction((tx) =>
        tx.query<{ first_salary_month: string }>(
          `insert into public.payroll_settings (tenant_id, first_salary_month)
           values ($1::uuid, $2)
           on conflict (tenant_id) do update
             set first_salary_month = coalesce(
               public.payroll_settings.first_salary_month,
               excluded.first_salary_month)
           returning first_salary_month`,
          [tenantId, month],
        ),
      );
      return res.rows[0].first_salary_month;
    } catch (error) {
      this.logger.error('Failed to save the first salary month:', { error });
      throw internalError('Failed to start the payroll run');
    }
  }
}
