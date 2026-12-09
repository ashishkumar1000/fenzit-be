import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PutPayrollRunOverrideDto } from './dto/payroll-run.dto';

const check = async (field: string) =>
  validate(
    plainToInstance(PutPayrollRunOverrideDto, {
      field,
      amount: '100.00',
      reason: 'x',
    }),
    { whitelist: true },
  );

describe('run override field list', () => {
  it.each(['pf_employee', 'esi_employee', 'tds'])('accepts %s', async (f) => {
    const errors = await check(f);
    expect(JSON.stringify(errors)).not.toContain('field must be');
  });

  it.each(['esi', 'ESI', 'esi_employer', ''])('rejects %j', async (f) => {
    const errors = await check(f);
    expect(JSON.stringify(errors)).toContain('esi_employee');
  });
});
