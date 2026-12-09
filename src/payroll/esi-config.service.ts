import { Injectable, Logger } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  internalError,
  requireTenant,
  validationError,
  writeAuditRow,
} from './payroll.helpers';
import { ESI_CONFIG_COLUMNS, esiRowFromDb, type EsiConfigRow } from './esi-run';
import { ESI_GOVT_DEFAULTS, rateUnits, toPaise } from './esi-statutory';
import {
  PayrollEsiConfigListView,
  PayrollEsiConfigView,
  PutPayrollEsiConfigDto,
} from './dto/payroll-esi.dto';

/** ₹1 crore in paise. */
const MAX_PAISE = 1_000_000_000;

const FIELDS = [
  'covered',
  'employeeRate',
  'employerRate',
  'wageCeiling',
  'dailyWageExemption',
  'wageBase',
  'rounding',
] as const;

/** The stored revision as the API answers it (same shape, no dropped field). */
const toView = (row: EsiConfigRow): PayrollEsiConfigView => ({ ...row });

/**
 * The tenant's dated ESI rules (owner decision D3): switch, rates, ceiling,
 * daily-wage exemption, wage base, rounding. Absent rows mean ESI is off.
 * PUT writes the whole row, so a saved revision never leans on an earlier
 * one. Zero database functions.
 */
@Injectable()
export class PayrollEsiConfigService {
  private readonly logger = new Logger(PayrollEsiConfigService.name);

  constructor(private readonly supabaseFactory: SupabaseClientFactory) {}

  async list(user: RequestUser): Promise<PayrollEsiConfigListView> {
    const tenantId = requireTenant(user);
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('payroll_esi_config')
      .select(ESI_CONFIG_COLUMNS)
      .eq('tenant_id', tenantId)
      .order('effective_from', { ascending: true });
    if (error) {
      this.logger.error('Failed to list the ESI config:', { error });
      throw internalError('Failed to load the ESI config');
    }
    return {
      rows: ((data ?? []) as unknown as Array<Record<string, unknown>>).map(
        (raw) => toView(esiRowFromDb(raw)),
      ),
      defaults: ESI_GOVT_DEFAULTS,
    };
  }

  async save(
    user: RequestUser,
    dto: PutPayrollEsiConfigDto,
  ): Promise<PayrollEsiConfigView> {
    const tenantId = requireTenant(user);
    // The DB backstops these, but a plain-English refusal beats a constraint
    // error; and the API never trusts the client's shape alone.
    if (toPaise(dto.wageCeiling) <= 0) {
      throw validationError('wageCeiling must be more than zero');
    }
    // keeps the exact paise maths far inside 2^53 and under numeric(18,2)
    if (
      toPaise(dto.wageCeiling) > MAX_PAISE ||
      toPaise(dto.dailyWageExemption) > MAX_PAISE
    ) {
      throw validationError('wageCeiling and dailyWageExemption are too large');
    }
    if (
      rateUnits(dto.employeeRate) > 1_000_000 ||
      rateUnits(dto.employerRate) > 1_000_000
    ) {
      throw validationError('a rate cannot be more than 100%');
    }
    const admin = this.supabaseFactory.createAdmin();

    const { data: raw, error: readError } = await admin
      .from('payroll_esi_config')
      .select(ESI_CONFIG_COLUMNS)
      .eq('tenant_id', tenantId)
      .eq('effective_from', dto.effectiveFrom)
      .maybeSingle<Record<string, unknown>>();
    if (readError) {
      this.logger.error('Failed to read the existing ESI revision:', {
        error: readError,
      });
      throw internalError('Failed to save the ESI config');
    }
    const existing = raw ? esiRowFromDb(raw) : undefined;
    // Compare numerically (the DB stores fixed decimals), every field.
    const same =
      existing &&
      existing.covered === dto.covered &&
      rateUnits(existing.employeeRate) === rateUnits(dto.employeeRate) &&
      rateUnits(existing.employerRate) === rateUnits(dto.employerRate) &&
      toPaise(existing.wageCeiling) === toPaise(dto.wageCeiling) &&
      toPaise(existing.dailyWageExemption) ===
        toPaise(dto.dailyWageExemption) &&
      existing.wageBase === dto.wageBase &&
      existing.rounding === dto.rounding;
    if (existing && same) return toView(existing);

    const { data: saved, error } = await admin
      .from('payroll_esi_config')
      .upsert(
        {
          tenant_id: tenantId,
          effective_from: dto.effectiveFrom,
          covered: dto.covered,
          employee_rate: dto.employeeRate,
          employer_rate: dto.employerRate,
          wage_ceiling: dto.wageCeiling,
          daily_wage_exemption: dto.dailyWageExemption,
          wage_base: dto.wageBase,
          rounding: dto.rounding,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'tenant_id,effective_from' },
      )
      .select(ESI_CONFIG_COLUMNS)
      .single<Record<string, unknown>>();
    if (error) {
      this.logger.error('Failed to save the ESI config:', { error });
      throw internalError('Failed to save the ESI config');
    }

    const pick = (source: object | undefined) =>
      source
        ? Object.fromEntries(
            FIELDS.map((f) => [f, (source as Record<string, unknown>)[f]]),
          )
        : undefined;
    await writeAuditRow(admin, this.logger, 'ESI config', {
      actorId: user.userId,
      tenantId,
      action: 'payroll.esi_config_saved',
      targetUser: null,
      details: {
        effective_from: dto.effectiveFrom,
        ...pick(dto),
        ...(existing ? { previous: pick(existing) } : {}),
      },
    });
    return toView(esiRowFromDb(saved));
  }
}
