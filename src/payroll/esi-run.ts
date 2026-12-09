import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { resolveEffective } from './effective-dating';
import { moneyText } from './formula';
import {
  esiDeduction,
  type EsiConfigValues,
  type EsiResult,
  type EsiRounding,
  type EsiWageBase,
} from './esi-statutory';
import { esiBaseWithOffCycle, type OffCycleLine } from './offcycle-math';

/** One stored ESI revision: the covered switch plus the whole rule set. */
export interface EsiConfigRow extends EsiConfigValues {
  effectiveFrom: string;
  covered: boolean;
  updatedAt: string;
}

export const ESI_CONFIG_COLUMNS =
  'effective_from, covered, employee_rate, employer_rate, wage_ceiling, daily_wage_exemption, wage_base, rounding, updated_at';

/** numeric(…) columns arrive as JS numbers; the API speaks fixed-decimal text. */
export function esiRowFromDb(raw: Record<string, unknown>): EsiConfigRow {
  return {
    effectiveFrom: String(raw['effective_from']),
    covered: raw['covered'] === true,
    employeeRate: Number(raw['employee_rate']).toFixed(4),
    employerRate: Number(raw['employer_rate']).toFixed(4),
    wageCeiling: moneyText(Number(raw['wage_ceiling'])),
    dailyWageExemption: moneyText(Number(raw['daily_wage_exemption'])),
    wageBase: raw['wage_base'] as EsiWageBase,
    rounding: raw['rounding'] as EsiRounding,
    updatedAt: String(raw['updated_at']),
  };
}

/** What the run needs once per month: the governing revision (none = ESI off)
 *  and the people the owner marked not covered. */
export async function loadEsiRunData(
  admin: ReturnType<SupabaseClientFactory['createAdmin']>,
  tenantId: string,
  month: string,
): Promise<{ config: EsiConfigRow | undefined; excluded: Set<string> }> {
  const [cfg, exc] = await Promise.all([
    admin
      .from('payroll_esi_config')
      .select(ESI_CONFIG_COLUMNS)
      .eq('tenant_id', tenantId),
    admin
      .from('payroll_esi_exclusions')
      .select('membership_id')
      .eq('tenant_id', tenantId)
      .eq('excluded', true),
  ]);
  if (cfg.error) throw new Error('the ESI config could not be loaded');
  if (exc.error) throw new Error('the ESI exclusions could not be loaded');
  const rows = (
    (cfg.data ?? []) as unknown as Array<Record<string, unknown>>
  ).map(esiRowFromDb);
  return {
    config: resolveEffective(rows, month),
    excluded: new Set(
      ((exc.data ?? []) as Array<{ membership_id: string }>).map(
        (r) => r.membership_id,
      ),
    ),
  };
}

export interface EsiMemberOutcome extends EsiResult {
  /** The switch covers the month, the person has an IP number, is not
   *  excluded, and is under the ceiling on the contract wage. */
  covered: boolean;
  /** The switch is on but the person has no IP number (run warning). */
  missingIpNumber: boolean;
}

const NONE: EsiMemberOutcome = {
  eligible: false,
  employee: '0.00',
  employer: '0.00',
  wages: '0.00',
  exempt: false,
  covered: false,
  missingIpNumber: false,
};

/**
 * One employee's ESI for the month. An override changes the employee figure,
 * never the eligibility; the employer share is always the computed one.
 */
export function esiForMember(inputs: {
  config: EsiConfigRow | undefined;
  hasIpNumber: boolean;
  excluded: boolean;
  /** Full-month contract wages from the salary structure. */
  contract: { gross: number; basic: number };
  /** Wages earned this period (after unpaid days), before extras. */
  earned: { gross: number; basic: number };
  offCycle: OffCycleLine[];
  paidDays: number;
  override?: number;
}): EsiMemberOutcome {
  const { config } = inputs;
  if (!config?.covered) return NONE;
  if (!inputs.hasIpNumber) return { ...NONE, missingIpNumber: true };
  if (inputs.excluded) return NONE;
  const base = config.wageBase;
  // No usable contract wage (no salary structure): nothing to judge or deduct.
  if (!Number.isFinite(inputs.contract[base])) return NONE;
  const result = esiDeduction({
    eligibilityWage: inputs.contract[base],
    contributionWage: esiBaseWithOffCycle(base, inputs.earned, inputs.offCycle),
    paidDays: inputs.paidDays,
    config,
  });
  if (!result.eligible) return NONE;
  const overridden = inputs.override !== undefined;
  return {
    ...result,
    employee: overridden ? moneyText(inputs.override!) : result.employee,
    // the waiver is a rule outcome; an owner's figure replaces it
    exempt: result.exempt && !overridden,
    covered: true,
    missingIpNumber: false,
  };
}
