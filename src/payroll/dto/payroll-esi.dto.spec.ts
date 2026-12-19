import { ValidationError, validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  PutPayrollEsiConfigDto,
  PutPayrollEsiExclusionDto,
} from './payroll-esi.dto';

/**
 * ESI config/exclusion DTO validation matrix: dated effectiveFrom must be a
 * real calendar date, rates are percentages 0-100 with at most 4 decimals,
 * amounts are money text, booleans stay strict, and every text field trims
 * before validation so whitespace-only input cannot slip through.
 */
async function validateOf<T extends object>(
  cls: new () => T,
  payload: Record<string, unknown>,
): Promise<ValidationError[]> {
  const instance = plainToInstance(cls as never, payload as never) as T;
  return validate(instance, { whitelist: true });
}

const valid = {
  effectiveFrom: '2026-12-01',
  covered: true,
  employeeRate: '0.75',
  employerRate: '3.25',
  wageCeiling: '21000.00',
  dailyWageExemption: '176.00',
  wageBase: 'basic',
  rounding: 'up',
};

const fieldErrors = async (overrides: Record<string, unknown>) =>
  (await validateOf(PutPayrollEsiConfigDto, { ...valid, ...overrides })).map(
    (e) => e.property,
  );

describe('PutPayrollEsiConfigDto', () => {
  it('accepts a well-formed revision and trims every text field', async () => {
    const dto = plainToInstance(PutPayrollEsiConfigDto, {
      effectiveFrom: ' 2026-12-01 ',
      covered: true,
      employeeRate: ' 0.7500 ',
      employerRate: '3.2500',
      wageCeiling: ' 21000.00 ',
      dailyWageExemption: ' 176.00 ',
      wageBase: ' basic ',
      rounding: ' up ',
    });
    expect(await validate(dto, { whitelist: true })).toHaveLength(0);
    expect(dto).toMatchObject({
      effectiveFrom: '2026-12-01',
      employeeRate: '0.7500',
      wageCeiling: '21000.00',
      wageBase: 'basic',
      rounding: 'up',
    });
  });

  it.each(['2026-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2025-1-1'])(
    'refuses %s because effectiveFrom must be a real YYYY-MM-DD date',
    async (date) => {
      expect(await fieldErrors({ effectiveFrom: date })).toContain(
        'effectiveFrom',
      );
    },
  );

  it('accepts leap day 2028-02-29 and trims an empty effectiveFrom into failure', async () => {
    expect(await fieldErrors({ effectiveFrom: '2028-02-29' })).toEqual([]);
    expect(await fieldErrors({ effectiveFrom: '   ' })).toContain(
      'effectiveFrom',
    );
    expect(await fieldErrors({ effectiveFrom: 20261201 })).toContain(
      'effectiveFrom',
    );
  });

  it('requires covered to be a real boolean', async () => {
    expect(await fieldErrors({ covered: 'true' })).toContain('covered');
    expect(await fieldErrors({ covered: 1 })).toContain('covered');
    expect(await fieldErrors({ covered: false })).toEqual([]);
  });

  it.each(['0', '100', '100.0000', '0.7500', '12.3456'])(
    'accepts rate boundary %s',
    async (rate) => {
      expect(await fieldErrors({ employeeRate: rate })).toEqual([]);
      expect(await fieldErrors({ employerRate: rate })).toEqual([]);
    },
  );

  it.each(['100.00000', '100.1', '101', '-1', '0.12345', '1e2', '', 'abc'])(
    'refuses malformed rate %s on both shares',
    async (rate) => {
      expect(await fieldErrors({ employeeRate: rate })).toContain(
        'employeeRate',
      );
      expect(await fieldErrors({ employerRate: rate })).toContain(
        'employerRate',
      );
    },
  );

  it.each(['0', '0.5', '21000.00', '999999999999'])(
    'accepts money text %s for the ceiling and exemption',
    async (amount) => {
      expect(await fieldErrors({ wageCeiling: amount })).toEqual([]);
      expect(await fieldErrors({ dailyWageExemption: amount })).toEqual([]);
    },
  );

  it.each(['-1', '21000.123', '1,000', '', '  ', '1e3'])(
    'refuses malformed money %s on both ceiling and exemption',
    async (amount) => {
      expect(await fieldErrors({ wageCeiling: amount })).toContain(
        'wageCeiling',
      );
      expect(await fieldErrors({ dailyWageExemption: amount })).toContain(
        'dailyWageExemption',
      );
    },
  );

  it('accepts only gross or basic as the wage base', async () => {
    expect(await fieldErrors({ wageBase: 'gross' })).toEqual([]);
    expect(await fieldErrors({ wageBase: 'grosss' })).toContain('wageBase');
    expect(await fieldErrors({ wageBase: 'BASIC' })).toContain('wageBase');
  });

  it('accepts only up, nearest or none as the rounding', async () => {
    for (const rounding of ['up', 'nearest', 'none']) {
      expect(await fieldErrors({ rounding })).toEqual([]);
    }
    expect(await fieldErrors({ rounding: 'down' })).toContain('rounding');
  });

  it('reports every missing required field instead of silently passing', async () => {
    const errors = await validateOf(PutPayrollEsiConfigDto, {});
    expect(errors.map((e) => e.property)).toEqual(
      expect.arrayContaining([
        'effectiveFrom',
        'covered',
        'employeeRate',
        'employerRate',
        'wageCeiling',
        'dailyWageExemption',
        'wageBase',
        'rounding',
      ]),
    );
  });
});

describe('PutPayrollEsiExclusionDto', () => {
  it('accepts true and false', async () => {
    expect(
      await validateOf(PutPayrollEsiExclusionDto, { excluded: true }),
    ).toHaveLength(0);
    expect(
      await validateOf(PutPayrollEsiExclusionDto, { excluded: false }),
    ).toHaveLength(0);
  });

  it('refuses missing, null or non-boolean values', async () => {
    for (const payload of [{}, { excluded: null }, { excluded: 'false' }]) {
      expect(
        await validateOf(PutPayrollEsiExclusionDto, payload),
      ).not.toHaveLength(0);
    }
  });
});
