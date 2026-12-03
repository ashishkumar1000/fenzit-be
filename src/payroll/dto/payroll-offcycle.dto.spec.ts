import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import {
  CreateOffCycleLineDto,
  REPEAT_COUNT_MESSAGE,
} from './payroll-offcycle.dto';

const base = {
  membershipId: '22222222-2222-4222-8222-222222222221',
  month: '2026-12',
  label: 'Loan EMI',
  amount: -2000,
  acknowledged: true,
};

const dtoWith = (extra: Record<string, unknown>) =>
  plainToInstance(CreateOffCycleLineDto, { ...base, ...extra });

async function repeatError(extra: Record<string, unknown>) {
  const errors = await validate(dtoWith(extra));
  return errors.find((e: ValidationError) => e.property === 'repeatMonths');
}

describe('CreateOffCycleLineDto — repeatMonths (28-10)', () => {
  it.each([2, 3, 12])('accepts %i months', async (repeatMonths) => {
    expect(await repeatError({ repeatMonths })).toBeUndefined();
  });

  it.each([0, 1, 13, 2.5, 'abc', ''])(
    'refuses %p with the plain copy',
    async (repeatMonths) => {
      const error = await repeatError({ repeatMonths });
      expect(error?.constraints).toBeDefined();
      expect(Object.values(error?.constraints ?? {})).toContain(
        REPEAT_COUNT_MESSAGE,
      );
    },
  );

  it('treats absent and null as the single-line path', async () => {
    expect(await repeatError({})).toBeUndefined();
    expect(await repeatError({ repeatMonths: null })).toBeUndefined();
  });
});
