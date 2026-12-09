/**
 * The pure ESI computation (Employees' State Insurance). NO I/O — the run
 * helper (esi-run.ts) resolves the inputs and calls this. Unlike PF, every
 * ESI figure here is owner-editable effective-dated config (owner decision
 * D3); ESI_GOVT_DEFAULTS is what the owner starts from.
 *
 * Money is integer PAISE and rates are integer ten-thousandths of a percent
 * all the way through, so a share is exact before it is rounded once:
 * 0.75% of 20,000.00 is exactly 150.00 (the float product 0.0075 × 20000 is
 * 150.00000000000003, which a round-up would turn into 151).
 */

export const ESI_WAGE_BASES = ['gross', 'basic'] as const;
export type EsiWageBase = (typeof ESI_WAGE_BASES)[number];
export const ESI_ROUNDINGS = ['up', 'nearest', 'none'] as const;
export type EsiRounding = (typeof ESI_ROUNDINGS)[number];

/** One effective-dated ESI revision, in the text shape the API speaks. */
export interface EsiConfigValues {
  /** Percent with up to 4 decimals, e.g. '0.7500'. */
  employeeRate: string;
  employerRate: string;
  /** Money text, e.g. '21000.00'. */
  wageCeiling: string;
  /** Average daily wage at or below which the employee share is waived. */
  dailyWageExemption: string;
  wageBase: EsiWageBase;
  rounding: EsiRounding;
}

/** The government's figures (verification record in the ESI plan). The wage
 *  base default is the owner's choice (D11). */
export const ESI_GOVT_DEFAULTS: EsiConfigValues = {
  employeeRate: '0.7500',
  employerRate: '3.2500',
  wageCeiling: '21000.00',
  dailyWageExemption: '176.00',
  wageBase: 'basic',
  rounding: 'up',
};

const PAISE_PER_RUPEE = 100;
/** A rate in ten-thousandths of a percent → paise = wagePaise × rate ÷ 1e6. */
const RATE_DIVISOR = 1_000_000;

/** Money text or number → integer paise. */
export function toPaise(value: string | number): number {
  return Math.round(Number(value) * PAISE_PER_RUPEE);
}

/** '0.7500' → 7500. */
export function rateUnits(rate: string): number {
  return Math.round(Number(rate) * 10_000);
}

/** The share for one rate, rounded once under the owner's rounding rule. */
function share(wagePaise: number, rate: string, rounding: EsiRounding): number {
  // exact numerator in units of 1e-6 paise; integers stay below 2^53.
  const numerator = wagePaise * rateUnits(rate);
  if (rounding === 'none') {
    return Math.floor((numerator + RATE_DIVISOR / 2) / RATE_DIVISOR);
  }
  const perRupee = RATE_DIVISOR * PAISE_PER_RUPEE;
  const whole = (numerator - (numerator % perRupee)) / perRupee;
  if (rounding === 'up') {
    return (numerator % perRupee === 0 ? whole : whole + 1) * PAISE_PER_RUPEE;
  }
  const half = numerator % perRupee >= perRupee / 2 ? 1 : 0;
  return (whole + half) * PAISE_PER_RUPEE;
}

const paiseText = (paise: number): string => (paise / 100).toFixed(2);

export interface EsiResult {
  /** Under the ceiling on the contract wage — the coverage test. */
  eligible: boolean;
  employee: string;
  employer: string;
  /** The contribution wage the shares were computed on ('0.00' if none). */
  wages: string;
  /** The daily-wage exemption waived the employee share. */
  exempt: boolean;
}

const NOT_COVERED: EsiResult = {
  eligible: false,
  employee: '0.00',
  employer: '0.00',
  wages: '0.00',
  exempt: false,
};

/**
 * Coverage is judged on `eligibilityWage` (the full-month contract wage under
 * the chosen base, so unpaid days or a one-off extra never flip it); the
 * shares are computed on `contributionWage` (the earned wage). The employee
 * share is waived — the employer still pays — when the average daily wage over
 * the paid days is at or below the exemption threshold.
 */
export function esiDeduction(inputs: {
  eligibilityWage: number;
  contributionWage: number;
  paidDays: number;
  config: EsiConfigValues;
}): EsiResult {
  const { config } = inputs;
  const wagePaise = Math.max(0, toPaise(inputs.contributionWage));
  if (toPaise(inputs.eligibilityWage) > toPaise(config.wageCeiling)) {
    return NOT_COVERED;
  }
  if (wagePaise === 0 || inputs.paidDays <= 0) {
    return { ...NOT_COVERED, eligible: true };
  }
  const exempt =
    wagePaise <=
    Math.round(toPaise(config.dailyWageExemption) * inputs.paidDays);
  return {
    eligible: true,
    employee: exempt
      ? '0.00'
      : paiseText(share(wagePaise, config.employeeRate, config.rounding)),
    employer: paiseText(share(wagePaise, config.employerRate, config.rounding)),
    wages: paiseText(wagePaise),
    exempt,
  };
}
