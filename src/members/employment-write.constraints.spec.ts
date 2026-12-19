import {
  ConflictException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  duplicateCodeConflict,
  readEmploymentInTx,
  writeEmploymentInTx,
  type EmploymentRow,
} from './employment-write';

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

afterEach(() => {
  jest.restoreAllMocks();
});

describe('writeEmploymentInTx — constraint mapping', () => {
  const txWith = (handler: (sql: string, params?: unknown[]) => unknown) =>
    ({ query: jest.fn(handler) }) as unknown as PoolClient;

  const update = (updates: Record<string, string | null>) => ({
    updates,
    changedFields: Object.keys(updates),
  });

  it('writes only the changed columns with the tenant and member guard', async () => {
    const tx = txWith(() => ({
      rows: [row({ pan: 'ABCPE1234F' })],
      rowCount: 1,
    }));
    const saved = await writeEmploymentInTx(
      tx,
      'tenant-A',
      'member-1',
      update({ pan: 'ABCPE1234F' }),
    );
    expect(saved.pan).toBe('ABCPE1234F');
    const [sql, params] = (tx.query as unknown as jest.Mock).mock.calls[0];
    expect(sql).toContain('where user_id = $1 and tenant_id = $2');
    expect(sql).toContain('pan = $3');
    expect(params).toEqual(['member-1', 'tenant-A', 'ABCPE1234F']);
  });

  it('rejects an empty update or a column outside the writable list before querying', async () => {
    const tx = txWith(() => ({ rows: [], rowCount: 0 }));
    await expect(
      writeEmploymentInTx(tx, 'tenant-A', 'member-1', update({})),
    ).rejects.toThrow('needs known, changed columns');
    await expect(
      writeEmploymentInTx(tx, 'tenant-A', 'member-1', update({ user_id: 'x' })),
    ).rejects.toThrow('needs known, changed columns');
    expect(tx.query).not.toHaveBeenCalled();
  });

  it.each([
    'memberships_uan_shape_check',
    'memberships_bank_account_shape_check',
    'memberships_pan_shape_check',
    'memberships_ifsc_shape_check',
  ])(
    'maps a field shape CHECK %s to 422 VALIDATION_ERROR',
    async (constraint) => {
      const tx = txWith(() => {
        throw Object.assign(new Error('check'), { code: '23514', constraint });
      });
      const err = await writeEmploymentInTx(
        tx,
        'tenant-A',
        'member-1',
        update({ pan: 'bad' }),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnprocessableEntityException);
      expect((err as UnprocessableEntityException).getResponse()).toMatchObject(
        {
          error_code: 'VALIDATION_ERROR',
          message:
            'The UAN must be exactly 12 digits, the bank account 9 to 18 digits, and PAN and IFSC in their standard format',
        },
      );
    },
  );

  it.each([
    'memberships_exit_needs_join_check',
    'memberships_exit_not_before_join_check',
  ])(
    'maps a stale join/exit CHECK %s to 409 EMPLOYMENT_RECORD_CHANGED',
    async (constraint) => {
      const tx = txWith(() => {
        throw Object.assign(new Error('check'), { code: '23514', constraint });
      });
      const err = await writeEmploymentInTx(
        tx,
        'tenant-A',
        'member-1',
        update({ exit_date: '2026-04-01' }),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        error_code: 'EMPLOYMENT_RECORD_CHANGED',
      });
    },
  );

  it('maps the employee-code unique index to 409 DUPLICATE_RESOURCE naming the code', async () => {
    const tx = txWith(() => {
      throw Object.assign(new Error('unique'), {
        code: '23505',
        constraint: 'memberships_tenant_employee_code_key',
      });
    });
    const err = await writeEmploymentInTx(
      tx,
      'tenant-A',
      'member-1',
      update({ employee_code: 'EMP-009' }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      error_code: 'DUPLICATE_RESOURCE',
      message:
        'Employee code EMP-009 is already used by another member of your company',
    });
  });

  it('maps no matched row to 404 RESOURCE_NOT_FOUND', async () => {
    const tx = txWith(() => ({ rows: [], rowCount: 0 }));
    await expect(
      writeEmploymentInTx(
        tx,
        'tenant-A',
        'member-1',
        update({ pan: 'ABCPE1234F' }),
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each([
    ['unknown check', { code: '23514', constraint: 'memberships_other_check' }],
    ['other unique', { code: '23505', constraint: 'memberships_pkey' }],
    ['connection failure', { code: '08006' }],
  ])(
    'maps %s to 500 without leaking the database error',
    async (_label, dbError) => {
      const logError = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const tx = txWith(() => {
        throw Object.assign(new Error('raw database detail'), {
          ...dbError,
          detail: 'Key (employee_code)=(EMP-1) PAN ABCPE1234F bank 1234567890',
        });
      });
      const err = await writeEmploymentInTx(
        tx,
        'tenant-A',
        'member-1',
        update({ pan: 'ABCPE1234F' }),
      ).catch((e: unknown) => e);
      expect((err as { status?: number }).status).toBe(500);
      expect(
        (err as { getResponse: () => unknown }).getResponse(),
      ).toMatchObject({
        error_code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to save the employment record',
      });
      const response = JSON.stringify(
        (err as { getResponse: () => unknown }).getResponse(),
      );
      expect(response).not.toContain('raw database detail');
      expect(response).not.toContain('ABCPE1234F');
      expect(logError).toHaveBeenCalledWith(
        'Failed to save the employment record:',
        { code: dbError.code, constraint: dbError.constraint },
      );
      const logged = JSON.stringify(logError.mock.calls);
      expect(logged).not.toContain('raw database detail');
      expect(logged).not.toContain('ABCPE1234F');
      expect(logged).not.toContain('1234567890');
      expect(logged).not.toContain('detail');
    },
  );

  it('duplicateCodeConflict carries the same 409 contract', () => {
    const err = duplicateCodeConflict('EMP-003');
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({
      error_code: 'DUPLICATE_RESOURCE',
      message:
        'Employee code EMP-003 is already used by another member of your company',
    });
  });

  it('readEmploymentInTx returns the row or null', async () => {
    const found = txWith(() => ({ rows: [row()], rowCount: 1 }));
    await expect(
      readEmploymentInTx(found, 'tenant-A', 'member-1'),
    ).resolves.toMatchObject({ user_id: 'member-1', employee_code: 'EMP-001' });
    const missing = txWith(() => ({ rows: [], rowCount: 0 }));
    await expect(
      readEmploymentInTx(missing, 'tenant-A', 'ghost'),
    ).resolves.toBeNull();
  });
});
