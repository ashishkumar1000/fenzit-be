import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  PayrollCalendarDateConstraint,
  PreviewSalaryStructureDto,
  PutSalaryStructureDto,
} from './salary-structures.dto';

/**
 * Structure DTO envelope rules: effectiveFrom must be a real calendar date
 * (not a regex-shaped impossible one like 2026-02-30), lines must be an
 * array, and the deep line validation belongs to the service.
 */
async function validateOf<T extends object>(
  cls: new () => T,
  payload: Record<string, unknown>,
) {
  const instance = plainToInstance(cls as never, payload as never) as T;
  return validate(instance, { whitelist: true });
}

describe('PayrollCalendarDateConstraint', () => {
  const constraint = new PayrollCalendarDateConstraint();

  it.each(['2026-01-31', '2026-12-01', '2028-02-29'])(
    'accepts real date %s',
    (value) => {
      expect(constraint.validate(value)).toBe(true);
    },
  );

  it.each([
    '2026-02-29',
    '2026-02-30',
    '2026-04-31',
    '2026-13-01',
    '2026-00-10',
    '2026-1-01',
    '2026-12-1',
    '20261201',
    '',
  ])('refuses malformed or impossible date %p', (value) => {
    expect(constraint.validate(value)).toBe(false);
  });

  it.each([null, undefined, 20261201, new Date('2026-12-01')])(
    'refuses non-string value %p',
    (value) => {
      expect(constraint.validate(value)).toBe(false);
    },
  );

  it('states the plain-English default message', () => {
    expect(constraint.defaultMessage()).toBe(
      'effectiveFrom must be a real calendar date in YYYY-MM-DD format',
    );
  });
});

describe('PutSalaryStructureDto', () => {
  it('accepts a well-formed envelope and trims effectiveFrom', async () => {
    const dto = plainToInstance(PutSalaryStructureDto, {
      effectiveFrom: ' 2026-09-01 ',
      lines: [],
    });
    expect(dto.effectiveFrom).toBe('2026-09-01');
    expect(await validate(dto, { whitelist: true })).toHaveLength(0);
  });

  it('refuses an impossible date or blank effectiveFrom', async () => {
    const impossible = await validateOf(PutSalaryStructureDto, {
      effectiveFrom: '2026-02-30',
      lines: [],
    });
    expect(impossible.map((e) => e.property)).toContain('effectiveFrom');
    const blank = await validateOf(PutSalaryStructureDto, {
      effectiveFrom: '   ',
      lines: [],
    });
    expect(blank.map((e) => e.property)).toContain('effectiveFrom');
  });

  it('requires lines to be an actual array', async () => {
    for (const lines of [null, undefined, 'basic', {}]) {
      const errors = await validateOf(PutSalaryStructureDto, {
        effectiveFrom: '2026-09-01',
        lines,
      });
      expect(errors.map((e) => e.property)).toContain('lines');
    }
  });
});

describe('PreviewSalaryStructureDto', () => {
  it('accepts an empty draft array and refuses non-arrays', async () => {
    expect(
      await validateOf(PreviewSalaryStructureDto, { lines: [] }),
    ).toHaveLength(0);
    expect(
      (await validateOf(PreviewSalaryStructureDto, { lines: {} })).map(
        (e) => e.property,
      ),
    ).toContain('lines');
    expect(
      (await validateOf(PreviewSalaryStructureDto, {})).map((e) => e.property),
    ).toContain('lines');
  });
});
