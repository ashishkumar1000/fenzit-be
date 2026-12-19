import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  HEAD_BASES,
  HEAD_KINDS,
  PatchDeductionHeadDto,
  PutDeductionHeadDto,
  PutHeadDeactivateDto,
  PutPayrollPfConfigDto,
  PutPayrollPfExclusionDto,
} from './payroll-deductions.dto';

/**
 * Deduction-head and PF DTO rules: text fields trim before validation, dates
 * must be real calendar dates, kinds/bases/booleans are strict, and the
 * exported kind/basis lists stay the single source the service validates from.
 */
async function validateOf<T extends object>(
  cls: new () => T,
  payload: Record<string, unknown>,
) {
  const instance = plainToInstance(cls as never, payload as never) as T;
  return validate(instance, { whitelist: true });
}

const validHead = {
  name: 'Professional Tax',
  kind: 'flat',
  amount: '200.00',
  effectiveFrom: '2026-09-01',
};

describe('PutDeductionHeadDto', () => {
  it('accepts a well-formed flat head and trims its text fields', async () => {
    const dto = plainToInstance(PutDeductionHeadDto, {
      name: '  Professional Tax  ',
      kind: ' flat ',
      amount: ' 200.00 ',
      effectiveFrom: ' 2026-09-01 ',
    });
    expect(await validate(dto, { whitelist: true })).toHaveLength(0);
    expect(dto).toMatchObject({
      name: 'Professional Tax',
      kind: 'flat',
      amount: '200.00',
      effectiveFrom: '2026-09-01',
    });
  });

  it('accepts a percent head with a valid basis', async () => {
    expect(
      await validateOf(PutDeductionHeadDto, {
        ...validHead,
        kind: 'percent',
        basis: 'gross',
      }),
    ).toHaveLength(0);
    expect(HEAD_KINDS).toEqual(['flat', 'percent']);
    expect(HEAD_BASES).toEqual(['basic', 'gross']);
  });

  it('refuses an unknown kind, missing fields and a blank name', async () => {
    expect(
      (
        await validateOf(PutDeductionHeadDto, { ...validHead, kind: 'rate' })
      ).map((e) => e.property),
    ).toContain('kind');
    expect(
      (
        await validateOf(PutDeductionHeadDto, { ...validHead, name: '   ' })
      ).map((e) => e.property),
    ).toContain('name');
    expect(
      (await validateOf(PutDeductionHeadDto, { ...validHead, amount: '' })).map(
        (e) => e.property,
      ),
    ).toContain('amount');
  });

  it('refuses an impossible date', async () => {
    expect(
      (
        await validateOf(PutDeductionHeadDto, {
          ...validHead,
          effectiveFrom: '2026-02-30',
        })
      ).map((e) => e.property),
    ).toContain('effectiveFrom');
  });

  it('accepts a 60-character name and rejects 61', async () => {
    expect(
      await validateOf(PutDeductionHeadDto, {
        ...validHead,
        name: 'a'.repeat(60),
      }),
    ).toHaveLength(0);
    expect(
      (
        await validateOf(PutDeductionHeadDto, {
          ...validHead,
          name: 'a'.repeat(61),
        })
      ).map((e) => e.property),
    ).toContain('name');
  });
});

describe('PatchDeductionHeadDto', () => {
  it('accepts a flat edit and trims', async () => {
    const dto = plainToInstance(PatchDeductionHeadDto, {
      kind: ' flat ',
      amount: ' 250.00 ',
    });
    expect(await validate(dto, { whitelist: true })).toHaveLength(0);
    expect(dto.amount).toBe('250.00');
  });

  it('refuses an unknown kind and non-string amount', async () => {
    expect(
      (await validateOf(PatchDeductionHeadDto, { kind: 'x', amount: '1' })).map(
        (e) => e.property,
      ),
    ).toContain('kind');
    expect(
      (
        await validateOf(PatchDeductionHeadDto, {
          kind: 'flat',
          amount: 10,
        })
      ).map((e) => e.property),
    ).toContain('amount');
  });
});

describe('PutHeadDeactivateDto', () => {
  it('accepts booleans and refuses missing or string values', async () => {
    expect(
      await validateOf(PutHeadDeactivateDto, { confirm: true }),
    ).toHaveLength(0);
    expect(
      await validateOf(PutHeadDeactivateDto, { confirm: false }),
    ).toHaveLength(0);
    expect(
      await validateOf(PutHeadDeactivateDto, { confirm: 'true' }),
    ).not.toHaveLength(0);
    expect(await validateOf(PutHeadDeactivateDto, {})).not.toHaveLength(0);
  });
});

describe('PF DTOs', () => {
  it('accepts a trimmed real-date PF config and strict boolean covered', async () => {
    const dto = plainToInstance(PutPayrollPfConfigDto, {
      effectiveFrom: ' 2026-09-01 ',
      covered: false,
    });
    expect(await validate(dto, { whitelist: true })).toHaveLength(0);
    expect(dto.effectiveFrom).toBe('2026-09-01');
  });

  it('refuses a malformed PF date or non-boolean covered', async () => {
    expect(
      (
        await validateOf(PutPayrollPfConfigDto, {
          effectiveFrom: '2026-02-30',
          covered: true,
        })
      ).map((e) => e.property),
    ).toContain('effectiveFrom');
    expect(
      (
        await validateOf(PutPayrollPfConfigDto, {
          effectiveFrom: '2026-09-01',
          covered: 'yes',
        })
      ).map((e) => e.property),
    ).toContain('covered');
  });

  it('requires a boolean excluded on the PF exclusion DTO', async () => {
    expect(
      await validateOf(PutPayrollPfExclusionDto, { excluded: true }),
    ).toHaveLength(0);
    expect(
      await validateOf(PutPayrollPfExclusionDto, { excluded: null }),
    ).not.toHaveLength(0);
  });
});
