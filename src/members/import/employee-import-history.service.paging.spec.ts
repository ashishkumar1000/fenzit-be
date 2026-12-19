import {
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import ExcelJS from 'exceljs';
import type { PoolClient } from 'pg';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import { Role } from '../../common/enums/role.enum';
import type { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import {
  EmployeeImportHistoryService,
  parseLimit,
} from './employee-import-history.service';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const HISTORY_ROW = {
  id: 'batch-1',
  file_name: 'team.xlsx',
  created_by_name: 'Owner',
  created_at: new Date('2026-12-01T10:00:00.000Z'),
  cursor_at: '2026-12-01 10:00:00+00',
  status: 'done',
  total_rows: 2,
  created_count: 2,
  failed_count: 0,
  skipped_count: 0,
  undone_at: null,
  undone_by_name: null,
};

function fakeTx(handler: (sql: string, params?: unknown[]) => unknown) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return handler(sql, params);
    }),
  };
  const pg = {
    withTransaction: (work: (client: PoolClient) => Promise<unknown>) =>
      work(tx as unknown as PoolClient),
  } as unknown as PgPoolFactory;
  return { service: new EmployeeImportHistoryService(pg), calls };
}

function build(history: unknown[]) {
  return fakeTx((sql) => {
    if (sql.includes('from public.employee_import_batches b')) {
      return { rows: history, rowCount: history.length };
    }
    throw new Error(`unclassified query: ${sql}`);
  });
}

describe('EmployeeImportHistoryService — list limit contract', () => {
  it.each([
    [undefined, 20],
    ['', 20],
    ['1', 1],
    ['50', 50],
    ['25', 25],
  ])('parseLimit(%j) is %i', (raw, expected) => {
    expect(parseLimit(raw)).toBe(expected);
  });

  it.each(['0', '51', '-1', '1.5', 'abc'])(
    'parseLimit(%j) refuses with 422 instead of clamping',
    (raw) => {
      let thrown: unknown;
      try {
        parseLimit(raw);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(UnprocessableEntityException);
      expect(
        (thrown as UnprocessableEntityException).getResponse(),
      ).toMatchObject({
        error_code: 'VALIDATION_ERROR',
        message: 'limit must be a whole number from 1 to 50',
      });
    },
  );

  it('lists the company history with the default limit and no cursor', async () => {
    const { service, calls } = build([HISTORY_ROW]);

    const page = await service.list(user, null, undefined);

    expect(page.items[0]).toMatchObject({ batchId: 'batch-1', total: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual(['tenant-A', null, null, 21]);
  });

  it('passes the parsed limit and decoded cursor through to the read', async () => {
    const { service, calls } = build([]);
    const cursor = Buffer.from(
      JSON.stringify([
        '2026-12-01T10:00:00Z',
        '11111111-1111-4111-8111-111111111111',
      ]),
    ).toString('base64url');

    await service.list(user, cursor, '7');

    expect(calls[0].params).toEqual([
      'tenant-A',
      '2026-12-01T10:00:00Z',
      '11111111-1111-4111-8111-111111111111',
      8,
    ]);
  });

  it('refuses a caller with no company before any read', async () => {
    const { service, calls } = build([]);

    await expect(
      service.list({ ...user, tenantId: null }, null, undefined),
    ).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });

  it('rejects a bad limit with 422 before reading the history', async () => {
    const { service, calls } = build([]);

    await expect(service.list(user, null, '999')).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(calls).toHaveLength(0);
  });
});

describe('EmployeeImportHistoryService — failed rows file', () => {
  it('builds the workbook from the failed and skipped rows of the tenant batch', async () => {
    const failedRows = [
      { row_number: 3, employee_name: 'Asha', issue: 'Fix mobile' },
      { row_number: 4, employee_name: null, issue: null },
    ];
    const { service, calls } = fakeTx((sql) => {
      if (sql.includes('from public.employee_import_rows r')) {
        return { rows: failedRows, rowCount: failedRows.length };
      }
      throw new Error(`unclassified query: ${sql}`);
    });

    const file = await service.failedRowsFile(user, 'batch-1');

    expect(calls[0].params).toEqual(['batch-1', 'tenant-A']);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file as unknown as ArrayBuffer);
    const sheet = wb.getWorksheet('Employees Not Added');
    expect(sheet?.getCell('A1').value).toBe('Row Number');
    expect(sheet?.getCell('B1').value).toBe('Employee Name');
    expect(sheet?.getCell('C1').value).toBe('Reason Not Added');
    expect(sheet?.getCell('A2').value).toBe(3);
    expect(sheet?.getCell('B2').value).toBe('Asha');
    expect(sheet?.getCell('C2').value).toBe('Fix mobile');
    expect(sheet?.getCell('A3').value).toBe(4);
    expect(sheet?.getCell('B3').value).toBe('');
    expect(sheet?.getCell('C3').value).toBe('');
  });

  it('answers 404 when the batch has no failed or skipped rows (or is another company)', async () => {
    const { service } = fakeTx(() => ({ rows: [], rowCount: 0 }));

    let thrown: unknown;
    try {
      await service.failedRowsFile(user, 'batch-1');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(NotFoundException);
    expect((thrown as NotFoundException).getResponse()).toMatchObject({
      error_code: 'RESOURCE_NOT_FOUND',
      message: 'Not found',
    });
  });

  it('refuses a caller with no company before reading the batch rows', async () => {
    const { service, calls } = fakeTx(() => ({ rows: [], rowCount: 0 }));

    await expect(
      service.failedRowsFile({ ...user, tenantId: null }, 'batch-1'),
    ).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });
});
