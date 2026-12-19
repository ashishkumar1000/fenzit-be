import { HttpException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { Role } from '../../common/enums/role.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import { EmployeeImportCheckService } from './employee-import.check.service';
import { ImportFileError } from './employee-import.parse';
import type { ImportRowDto } from './dto/validate-import.dto';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const CSV = Buffer.from(
  'Full name *,Mobile number *\nAsha Rao,9111111111\n',
  'utf8',
);

function snapshotQuery(sql: string) {
  if (sql.includes('from public.attendance_offices')) return { rows: [] };
  if (sql.includes('from public.skills where is_active')) return { rows: [] };
  if (sql.includes('from public.memberships m')) return { rows: [] };
  if (sql.includes('where u.country_code')) return { rows: [] };
  throw new Error(`unclassified query: ${sql}`);
}

function build() {
  const withTransaction = jest.fn(
    (work: (client: PoolClient) => Promise<unknown>) =>
      work({
        query: jest.fn((sql: string) => snapshotQuery(sql)),
      } as unknown as PoolClient),
  );
  const pg = { withTransaction } as unknown as PgPoolFactory;
  return { service: new EmployeeImportCheckService(pg), withTransaction };
}

describe('EmployeeImportCheckService', () => {
  it('parses a CSV and validates every row in one call', async () => {
    const { service } = build();

    const out = await service.parseAndValidate(user, CSV, 'text/csv');

    expect(out.rows).toHaveLength(1);
    expect(out.rows[0]).toMatchObject({
      rowNumber: 2,
      values: { fullName: 'Asha Rao', mobile: '9111111111' },
    });
    expect(out.ignoredColumns).toEqual([]);
    expect(out.counts).toEqual({ total: 1, ready: 1, warning: 0, error: 0 });
    expect(out.results[0]).toMatchObject({ rowNumber: 2, status: 'ready' });
  });

  it('reports a file-level parse error without reading the company snapshot', async () => {
    const { service, withTransaction } = build();

    const err = await service
      .parseAndValidate(
        user,
        Buffer.from('not a workbook'),
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      )
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ImportFileError);
    expect((err as ImportFileError).code).toBe('UNREADABLE');
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('validates rows sent back by the browser with the same row counts', async () => {
    const { service } = build();
    const rows = [
      { rowNumber: 2, fullName: 'Asha Rao', mobile: '9111111111' },
      { rowNumber: 3, fullName: 'Bad', mobile: '123' },
    ] as ImportRowDto[];

    const out = await service.validateRows(user, rows);

    expect(out.counts).toEqual({ total: 2, ready: 1, warning: 0, error: 1 });
    expect(out.results.find((r) => r.rowNumber === 3)?.status).toBe('error');
  });

  it('errorRows returns the caller rows with the server re-validation output', async () => {
    const { service } = build();
    const rows = [{ rowNumber: 2, fullName: 'Bad' }] as ImportRowDto[];

    const out = await service.errorRows(user, rows);

    expect(out.rows).toBe(rows);
    expect(out.output.results[0]).toMatchObject({
      rowNumber: 2,
      status: 'error',
    });
  });

  const limitedRows = [
    { rowNumber: 2, fullName: 'Asha Rao', mobile: '9111111111' },
  ] as ImportRowDto[];
  const limitedCalls: Array<
    [
      string,
      (
        service: EmployeeImportCheckService,
        caller: RequestUser,
      ) => Promise<unknown>,
    ]
  > = [
    ['validateRows', (s, c) => s.validateRows(c, limitedRows)],
    ['parseAndValidate', (s, c) => s.parseAndValidate(c, CSV, 'text/csv')],
    ['errorRows', (s, c) => s.errorRows(c, limitedRows)],
  ];

  it.each(limitedCalls)(
    'applies the per-company rate limit to %s (30 a minute, 31st is 429)',
    async (_name, call) => {
      const { service } = build();
      for (let i = 0; i < 30; i += 1) {
        await call(service, user);
      }

      await expect(call(service, user)).rejects.toBeInstanceOf(HttpException);
      await expect(
        call(service, { ...user, tenantId: 'tenant-B' }),
      ).resolves.toBeDefined();
    },
  );

  it.each([
    [
      'parseAndValidate',
      (service: EmployeeImportCheckService, caller: RequestUser) =>
        service.parseAndValidate(caller, CSV, 'text/csv'),
    ],
    [
      'validateRows',
      (service: EmployeeImportCheckService, caller: RequestUser) =>
        service.validateRows(caller, []),
    ],
    [
      'errorRows',
      (service: EmployeeImportCheckService, caller: RequestUser) =>
        service.errorRows(caller, []),
    ],
  ])(
    '%s refuses a caller with no company before any read',
    async (_n, call) => {
      const { service, withTransaction } = build();

      await expect(
        call(service, { ...user, tenantId: null }),
      ).rejects.toMatchObject({ status: 400 });
      expect(withTransaction).not.toHaveBeenCalled();
    },
  );
});
