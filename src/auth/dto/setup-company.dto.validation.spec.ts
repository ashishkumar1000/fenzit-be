import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SetupCompanyDto } from './setup-company.dto';

async function errorsFor(plain: Record<string, unknown>) {
  const instance = plainToInstance(SetupCompanyDto, plain);
  return { instance, errors: await validate(instance) };
}

function constraintsOf(
  errors: Array<{ property: string; constraints?: Record<string, string> }>,
  property: string,
): Record<string, string> | undefined {
  return errors.find((e) => e.property === property)?.constraints;
}

describe('SetupCompanyDto validation', () => {
  const base = { companyName: 'Jobzo Services Pvt Ltd', stateCode: 'KA' };

  it('accepts a minimal setup and trims the optional owner name', async () => {
    const { instance, errors } = await errorsFor({
      ...base,
      name: '  Ravi Kumar  ',
    });
    expect(errors).toHaveLength(0);
    expect(instance.name).toBe('Ravi Kumar');
  });

  it('rejects an empty or whitespace-only name after trim', async () => {
    const blank = await errorsFor({ ...base, name: '   ' });
    expect(blank.instance.name).toBe('');
    expect(constraintsOf(blank.errors, 'name')).toEqual({
      isNotEmpty: 'name must not be empty or whitespace',
    });
    expect(
      (await errorsFor({ ...base, name: 42 })).errors.some(
        (e) => e.property === 'name',
      ),
    ).toBe(true);
  });

  it('caps the owner name at 100 characters', async () => {
    expect(
      (await errorsFor({ ...base, name: 'a'.repeat(100) })).errors,
    ).toHaveLength(0);
    const over = await errorsFor({ ...base, name: 'a'.repeat(101) });
    expect(constraintsOf(over.errors, 'name')).toEqual({
      maxLength: 'name must be at most 100 characters',
    });
  });

  it('requires companyName as a non-empty string', async () => {
    for (const companyName of [undefined, '', 42]) {
      expect(
        (await errorsFor({ ...base, companyName })).errors.some(
          (e) => e.property === 'companyName',
        ),
      ).toBe(true);
    }
  });

  it('requires an uppercase two-letter stateCode', async () => {
    expect(
      constraintsOf((await errorsFor(base)).errors, 'stateCode'),
    ).toBeUndefined();
    for (const stateCode of ['ka', 'K1', 'KAA', '']) {
      const { errors } = await errorsFor({ ...base, stateCode });
      expect(constraintsOf(errors, 'stateCode')).toEqual({
        matches: 'stateCode must be a 2-letter uppercase code (e.g. KA, MH)',
      });
    }
  });

  it('validates the optional GSTIN format and accepts absent values', async () => {
    expect((await errorsFor(base)).errors).toHaveLength(0);
    expect(
      (await errorsFor({ ...base, gstin: '29ABCDE1234F1Z5' })).errors,
    ).toHaveLength(0);
    for (const gstin of ['29abcde1234f1z5', '29ABCDE1234F1Z', 'INVALID']) {
      const { errors } = await errorsFor({ ...base, gstin });
      expect(constraintsOf(errors, 'gstin')).toEqual({
        matches: 'Invalid GSTIN format',
      });
    }
  });

  it('rejects non-string optional address and upiVpa', async () => {
    for (const field of ['address', 'upiVpa']) {
      expect(
        (await errorsFor({ ...base, [field]: 42 })).errors.some(
          (e) => e.property === field,
        ),
      ).toBe(true);
    }
    expect(
      (
        await errorsFor({
          ...base,
          address: '12 MG Road',
          upiVpa: 'jobzo@upi',
        })
      ).errors,
    ).toHaveLength(0);
  });
});
