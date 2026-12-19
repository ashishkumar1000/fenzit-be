import { ValidationError, validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { PutPayrollRunOverrideDto } from './payroll-run.dto';

/**
 * PutPayrollRunOverrideDto envelope validation: month is a real YYYY-MM,
 * amount is trimmed money text within 12 integer digits and 2 decimals,
 * field is one of the three computed amounts, and the liability
 * acknowledgment must be a boolean. Deep rules (locked month, employee
 * scope) belong to PayrollRunOverrideService.
 */
const valid = {
  month: '2026-10',
  field: 'pf_employee',
  amount: '12000.00',
  acknowledgedLiability: true,
};

async function validatePayload(
  payload: Record<string, unknown>,
): Promise<ValidationError[]> {
  const dto = plainToInstance(PutPayrollRunOverrideDto, payload);
  return validate(dto, { whitelist: true });
}

async function errorsFor(
  payload: Record<string, unknown>,
  property: string,
): Promise<ValidationError[]> {
  return (await validatePayload(payload)).filter(
    (e) => e.property === property,
  );
}

describe('PutPayrollRunOverrideDto', () => {
  it('accepts a well-formed override and trims its text fields', async () => {
    const dto = plainToInstance(PutPayrollRunOverrideDto, {
      month: ' 2026-10 ',
      field: ' tds ',
      amount: ' 12000.50 ',
      acknowledgedLiability: true,
    });
    expect(await validate(dto, { whitelist: true })).toHaveLength(0);
    expect(dto).toMatchObject({
      month: '2026-10',
      field: 'tds',
      amount: '12000.50',
    });
  });

  it.each(['2026-01', '2026-12', '2025-10'])(
    'accepts real month %s',
    async (month) => {
      expect(await errorsFor({ ...valid, month }, 'month')).toHaveLength(0);
    },
  );

  it.each([
    '',
    '   ',
    '2026-13',
    '2026-00',
    '2026-1',
    '202610',
    'October 2026',
  ])('rejects malformed month %j', async (month) => {
    const errors = await errorsFor({ ...valid, month }, 'month');
    expect(errors).toHaveLength(1);
    expect(errors[0].constraints).toEqual(
      expect.objectContaining({
        [month.trim() === '' ? 'isNotEmpty' : 'matches']: expect.any(String),
      }),
    );
  });

  it.each([202610, null, undefined])(
    'rejects non-string month %p',
    async (month) => {
      const errors = await errorsFor({ ...valid, month }, 'month');
      expect(errors).toHaveLength(1);
      expect(errors[0].constraints).toEqual(
        expect.objectContaining({ isString: expect.any(String) }),
      );
    },
  );

  it('rejects a missing month', async () => {
    const { month: _month, ...without } = valid;
    const errors = await errorsFor(without, 'month');
    expect(errors).toHaveLength(1);
    expect(errors[0].constraints).toEqual(
      expect.objectContaining({ isNotEmpty: expect.any(String) }),
    );
  });

  it.each(['pf_employee', 'esi_employee', 'tds'])(
    'accepts field %s',
    async (field) => {
      expect(await errorsFor({ ...valid, field }, 'field')).toHaveLength(0);
    },
  );

  it.each(['esi', 'ESI', 'esi_employer', ''])(
    'rejects field %j with the isIn constraint',
    async (field) => {
      const errors = await errorsFor({ ...valid, field }, 'field');
      expect(errors).toHaveLength(1);
      expect(errors[0].constraints).toHaveProperty('isIn');
      expect(JSON.stringify(errors)).toContain(
        'field must be pf_employee, esi_employee or tds',
      );
    },
  );

  it('accepts the max 12-digit amount with 2 decimals and integer money', async () => {
    for (const amount of ['999999999999.99', '12000', '0', '0.01']) {
      expect(await errorsFor({ ...valid, amount }, 'amount')).toHaveLength(0);
    }
  });

  it.each([
    ['blank', '   '],
    ['negative', '-1.00'],
    ['3 decimals', '12.345'],
    ['13 integer digits', '1000000000000.00'],
    ['separator', '1,000.00'],
    ['scientific', '1e3'],
  ])('rejects malformed amount (%s)', async (_label, amount) => {
    const errors = await errorsFor({ ...valid, amount }, 'amount');
    expect(errors).toHaveLength(1);
    expect(errors[0].constraints).toEqual(
      expect.objectContaining({
        [amount.trim() === '' ? 'isNotEmpty' : 'matches']: expect.any(String),
      }),
    );
  });

  it.each([12000, NaN, null, undefined])(
    'rejects non-string amount %p',
    async (amount) => {
      const errors = await errorsFor({ ...valid, amount }, 'amount');
      expect(errors).toHaveLength(1);
      expect(errors[0].constraints).toEqual(
        expect.objectContaining({ isString: expect.any(String) }),
      );
    },
  );

  it('rejects a missing amount', async () => {
    const { amount: _amount, ...without } = valid;
    const errors = await errorsFor(without, 'amount');
    expect(errors).toHaveLength(1);
    expect(errors[0].constraints).toEqual(
      expect.objectContaining({ isNotEmpty: expect.any(String) }),
    );
  });

  it('accepts acknowledgedLiability true', async () => {
    expect(
      await errorsFor(
        { ...valid, acknowledgedLiability: true },
        'acknowledgedLiability',
      ),
    ).toHaveLength(0);
  });

  it.each(['true', 1, null, undefined])(
    'rejects non-boolean acknowledgedLiability %p with isBoolean',
    async (acknowledgedLiability) => {
      const errors = await errorsFor(
        { ...valid, acknowledgedLiability },
        'acknowledgedLiability',
      );
      expect(errors).toHaveLength(1);
      expect(errors[0].constraints).toEqual(
        expect.objectContaining({ isBoolean: expect.any(String) }),
      );
      expect(errors[0].constraints?.['isBoolean']).toBe(
        'acknowledgedLiability must be true',
      );
    },
  );
});
