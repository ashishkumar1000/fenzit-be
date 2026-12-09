import { Injectable, Logger } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { internalError, requireTenant, writeAuditRow } from './payroll.helpers';
import { isMonthKey, resolveEffective } from './effective-dating';
import { moneyText } from './formula';
import { pfDeduction } from './statutory';
import {
  PayrollPfConfigView,
  PutPayrollPfConfigDto,
} from './dto/payroll-deductions.dto';

interface PfConfigRow {
  effective_from: string;
  covered: boolean;
  updated_at: string;
}

const PF_CONFIG_COLUMNS = 'effective_from, covered, updated_at';

/**
 * The tenant's PF-covered switch, effective-dated per month-start like every
 * payroll policy setting (CAP-6). Absent rows mean NOT covered — the switch
 * is off by default; a covered-on row's resolved month is the first-coverage
 * month, and an unlocked re-run of an earlier month resolves that month as
 * not covered even though the switch is on today. Zero database functions.
 */
@Injectable()
export class PayrollPfConfigService {
  private readonly logger = new Logger(PayrollPfConfigService.name);

  constructor(private readonly supabaseFactory: SupabaseClientFactory) {}

  /** The dated switch revisions, oldest first. */
  async list(user: RequestUser): Promise<PayrollPfConfigView[]> {
    const tenantId = requireTenant(user);
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('payroll_pf_config')
      .select(PF_CONFIG_COLUMNS)
      .eq('tenant_id', tenantId)
      .order('effective_from', { ascending: true });
    if (error) {
      this.logger.error('Failed to list the PF config:', { error });
      throw internalError('Failed to load the PF config');
    }
    return ((data ?? []) as unknown as PfConfigRow[]).map((row) => ({
      effectiveFrom: row.effective_from,
      covered: row.covered,
      updatedAt: row.updated_at,
    }));
  }

  async save(
    user: RequestUser,
    dto: PutPayrollPfConfigDto,
  ): Promise<PayrollPfConfigView> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();

    const { data: existing, error: existingError } = await admin
      .from('payroll_pf_config')
      .select(PF_CONFIG_COLUMNS)
      .eq('tenant_id', tenantId)
      .eq('effective_from', dto.effectiveFrom)
      .maybeSingle<PfConfigRow>();
    if (existingError) {
      this.logger.error('Failed to read the existing PF revision:', {
        error: existingError,
      });
      throw internalError('Failed to save the PF config');
    }
    if (existing && existing.covered === dto.covered) {
      return {
        effectiveFrom: existing.effective_from,
        covered: existing.covered,
        updatedAt: existing.updated_at,
      };
    }

    const { data: row, error } = await admin
      .from('payroll_pf_config')
      .upsert(
        {
          tenant_id: tenantId,
          effective_from: dto.effectiveFrom,
          covered: dto.covered,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'tenant_id,effective_from' },
      )
      .select(PF_CONFIG_COLUMNS)
      .single<PfConfigRow>();
    if (error) {
      this.logger.error('Failed to save the PF config:', { error });
      throw internalError('Failed to save the PF config');
    }

    await writeAuditRow(admin, this.logger, 'PF config', {
      actorId: user.userId,
      tenantId,
      action: 'payroll.pf_config_saved',
      targetUser: null,
      details: {
        effective_from: dto.effectiveFrom,
        covered: dto.covered,
        ...(existing ? { previous: { covered: existing.covered } } : {}),
      },
    });
    return {
      effectiveFrom: row.effective_from,
      covered: row.covered,
      updatedAt: row.updated_at,
    };
  }
}

/** The stored switch rows as the resolver reads them. */
export interface PfCoveredRow {
  effectiveFrom: string;
  covered: boolean;
}

/**
 * Whether the switch covers a run month: month-start resolution over the
 * dated rows; no governing row means not covered. The switch is only one of
 * the three conditions (employeePfCovered): the employee must also carry both
 * PF numbers and must not be marked not covered.
 */
export function resolvePfCovered(rows: PfCoveredRow[], month: string): boolean {
  // A malformed month would lexically resolve the wrong row — refuse
  // loudly, the same contract pfWageCeiling keeps.
  if (!isMonthKey(month)) {
    throw new Error('resolvePfCovered needs a real month written as YYYY-MM');
  }
  return resolveEffective(rows, month)?.covered ?? false;
}

/**
 * The covered decision for one employee in one run month: PF is deducted only
 * when the switch covers the month, the employee carries both a PF account
 * number and a UAN, and the admin has not marked them not covered. Someone
 * missing either number is never deducted, whatever the switch says.
 */
export function employeePfCovered(inputs: {
  configured: boolean;
  switchCovered: boolean;
  excluded: boolean;
}): boolean {
  return inputs.switchCovered && inputs.configured && !inputs.excluded;
}

/** Both halves of the PF identity, trimmed so a stray space is not a number.
 *  The console and the run engine must ask this same question. */
export function hasBothPfNumbers(inputs: {
  uan_number: string | null;
  pf_account_number: string | null;
}): boolean {
  return Boolean(inputs.uan_number?.trim() && inputs.pf_account_number?.trim());
}

/**
 * The PF employee amount for one payslip. Zero unless the switch covers the
 * month and the employee is covered by the rule; a stored override may change
 * the figure, never the eligibility — no configured amount can create a
 * deduction for someone the rule excludes.
 */
export function pfEmployeeAmount(inputs: {
  covered: boolean;
  pfBase: number;
  ceiling: string;
  override?: number;
}): string {
  if (!inputs.covered) return '0.00';
  if (inputs.override !== undefined) return moneyText(inputs.override);
  if (inputs.pfBase <= 0) return '0.00';
  return pfDeduction(moneyText(inputs.pfBase), inputs.ceiling).employee;
}
