import { UnprocessableEntityException } from '@nestjs/common';
import { buildEmploymentUpdate, type EmploymentRow } from './employment-write';
import type { UpdateEmploymentDto } from './dto/update-employment.dto';

const TODAY = '2026-04-12';

function row(over: Partial<EmploymentRow> = {}): EmploymentRow {
  return {
    user_id: 'member-1',
    employee_code: 'EMP-001',
    join_date: '2026-01-01',
    exit_date: null,
    pan: null,
    date_of_birth: null,
    father_name: null,
    mother_name: null,
    spouse_name: null,
    pf_account_number: null,
    uan_number: null,
    esi_number: null,
    designation: null,
    department: null,
    bank_account_number: null,
    ifsc_code: null,
    bank_name: null,
    ...over,
  };
}

function errorOf(run: () => unknown): UnprocessableEntityException {
  let thrown: unknown;
  try {
    run();
  } catch (err) {
    thrown = err;
  }
  return thrown as UnprocessableEntityException;
}

describe('buildEmploymentUpdate — employment rules', () => {
  it('accepts a date of birth giving exactly 14 years on the day, refuses a day early', () => {
    expect(
      buildEmploymentUpdate(
        row(),
        { dateOfBirth: '2012-04-12' } as UpdateEmploymentDto,
        '2026-04-12',
      ).changedFields,
    ).toEqual(['date_of_birth']);

    const err = errorOf(() =>
      buildEmploymentUpdate(
        row(),
        { dateOfBirth: '2012-04-13' } as UpdateEmploymentDto,
        '2026-04-12',
      ),
    );
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    expect(err.getResponse()).toMatchObject({
      error_code: 'VALIDATION_ERROR',
      message: 'dateOfBirth must give an age of at least 14 years',
    });
  });

  it('treats a 29 Feb birth as turning 14 on 1 March in a non-leap year', () => {
    expect(() =>
      buildEmploymentUpdate(
        row(),
        { dateOfBirth: '2012-02-29' } as UpdateEmploymentDto,
        '2026-02-28',
      ),
    ).toThrow(UnprocessableEntityException);
    expect(
      buildEmploymentUpdate(
        row(),
        { dateOfBirth: '2012-02-29' } as UpdateEmploymentDto,
        '2026-03-01',
      ).updates,
    ).toEqual({ date_of_birth: '2012-02-29' });
  });

  it('refuses a future (or today) date of birth as under 14', () => {
    for (const dob of ['2026-04-13', '2026-04-12', '2030-01-01']) {
      expect(() =>
        buildEmploymentUpdate(
          row(),
          { dateOfBirth: dob } as UpdateEmploymentDto,
          TODAY,
        ),
      ).toThrow(UnprocessableEntityException);
    }
  });

  it.each([
    ['joinDate', '2026-02-30'],
    ['exitDate', '2026-13-01'],
    ['dateOfBirth', '2026-02-29'],
  ])('refuses %s %j as not a real calendar date', (key, date) => {
    const err = errorOf(() =>
      buildEmploymentUpdate(
        row(),
        { [key]: date } as UpdateEmploymentDto,
        TODAY,
      ),
    );
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    expect((err.getResponse() as { message: string }).message).toContain(key);
    expect((err.getResponse() as { message: string }).message).toContain(
      'not a real calendar date',
    );
  });

  it('refuses an exit without a join, before a join, or when clearing the join leaves an exit', () => {
    const cases: Array<[EmploymentRow, UpdateEmploymentDto, string]> = [
      [
        row({ join_date: null }),
        { exitDate: '2026-04-01' } as UpdateEmploymentDto,
        'joining date',
      ],
      [
        row({ join_date: '2026-04-01' }),
        { exitDate: '2026-03-31' } as UpdateEmploymentDto,
        'cannot be before',
      ],
      [
        row({ join_date: '2026-01-01', exit_date: '2026-03-01' }),
        { joinDate: null } as UpdateEmploymentDto,
        'joining date',
      ],
    ];
    for (const [base, dto, message] of cases) {
      const err = errorOf(() => buildEmploymentUpdate(base, dto, TODAY));
      expect(err).toBeInstanceOf(UnprocessableEntityException);
      expect((err.getResponse() as { message: string }).message).toContain(
        message,
      );
    }
  });

  it('allows exit on the join date, and clearing the exit', () => {
    expect(
      buildEmploymentUpdate(
        row({ join_date: '2026-04-01' }),
        { exitDate: '2026-04-01' } as UpdateEmploymentDto,
        TODAY,
      ).updates,
    ).toEqual({ exit_date: '2026-04-01' });
    expect(
      buildEmploymentUpdate(
        row({ exit_date: '2026-04-01' }),
        { exitDate: null } as UpdateEmploymentDto,
        TODAY,
      ).updates,
    ).toEqual({ exit_date: null });
  });

  it('never lets the employee code be cleared, including blank text', () => {
    for (const employeeCode of [null, '', '   ']) {
      const err = errorOf(() =>
        buildEmploymentUpdate(
          row(),
          { employeeCode } as UpdateEmploymentDto,
          TODAY,
        ),
      );
      expect(err).toBeInstanceOf(UnprocessableEntityException);
      expect((err.getResponse() as { message: string }).message).toContain(
        'permanent',
      );
    }
    expect(
      buildEmploymentUpdate(
        row(),
        { employeeCode: 'EMP-002' } as UpdateEmploymentDto,
        TODAY,
      ).updates,
    ).toEqual({ employee_code: 'EMP-002' });
  });

  it('trims text, clears empty-after-trim values, skips unchanged fields and never widens columns', () => {
    const update = buildEmploymentUpdate(
      row({
        designation: 'Field Technician',
        department: 'Field Ops',
        bank_name: 'Old Bank',
      }),
      {
        designation: '  Senior Technician  ',
        department: '   ',
        pan: '  ABCPE1234F  ',
        bankName: '   ',
      } as unknown as UpdateEmploymentDto,
      TODAY,
    );

    expect(update.updates).toEqual({
      pan: 'ABCPE1234F',
      designation: 'Senior Technician',
      department: null,
      bank_name: null,
    });
    expect(update.changedFields).toEqual([
      'pan',
      'designation',
      'department',
      'bank_name',
    ]);
  });

  it('ignores unknown DTO keys and never turns them into column writes', () => {
    const update = buildEmploymentUpdate(
      row(),
      {
        designation: 'Lead',
        role: 'company_admin',
        tenant_id: 'other-tenant',
        user_id: 'someone-else',
      } as unknown as UpdateEmploymentDto,
      TODAY,
    );

    expect(update.updates).toEqual({ designation: 'Lead' });
    expect(update.changedFields).toEqual(['designation']);
    for (const key of ['role', 'tenant_id', 'user_id']) {
      expect(update.updates).not.toHaveProperty(key);
    }
  });

  it('returns an empty change set when nothing moves', () => {
    const update = buildEmploymentUpdate(
      row({ designation: 'Field Technician' }),
      {
        designation: 'Field Technician',
        employeeCode: 'EMP-001',
        joinDate: '2026-01-01',
      } as UpdateEmploymentDto,
      TODAY,
    );
    expect(update).toEqual({ updates: {}, changedFields: [] });
  });
});
