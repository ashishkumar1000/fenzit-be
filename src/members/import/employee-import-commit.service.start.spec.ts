import {
  ConflictException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import { Role } from '../../common/enums/role.enum';
import { canonicalJson } from '../../common/interceptors/idempotency.interceptor';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import { EmployeeImportCommitService } from './employee-import-commit.service';
import { EmployeeImportRunner } from './employee-import-runner';
import type { CommitImportDto } from './dto/commit-import.dto';
import type { ImportRowDto } from './dto/validate-import.dto';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const VALID_ROW = { rowNumber: 2, fullName: 'Asha Rao', mobile: '9111111111' };
const BAD_ROW = { rowNumber: 3, fullName: '', mobile: '' };

const dto = (over: Partial<CommitImportDto> = {}): CommitImportDto => ({
  fileName: 'team.xlsx',
  inviteMode: 'now',
  rows: [VALID_ROW, BAD_ROW] as ImportRowDto[],
  ...over,
});

const hashOf = (body: CommitImportDto) =>
  createHash('sha256')
    .update(
      canonicalJson({
        rows: body.rows,
        inviteMode: body.inviteMode,
        fileName: body.fileName,
      }),
    )
    .digest('hex');

interface Prior {
  id: string;
  total_rows: number;
  skipped_count: number;
  request_hash: string;
}

function fakePg(state: { prior?: Prior | null; running?: number } = {}) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes('attendance_lock_tenant'))
        return { rows: [], rowCount: 0 };
      if (sql.includes('idempotency_key = $2::uuid')) {
        const rows = state.prior ? [state.prior] : [];
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("status = 'running'") && sql.includes('select 1')) {
        const n = state.running ?? 0;
        return { rows: n ? [{ '?column?': 1 }] : [], rowCount: n };
      }
      if (sql.includes('from public.attendance_offices')) return { rows: [] };
      if (sql.includes('from public.skills where is_active'))
        return { rows: [] };
      if (sql.includes('from public.memberships m')) return { rows: [] };
      if (sql.includes('where u.country_code')) return { rows: [] };
      if (sql.includes('insert into public.employee_import_batches')) {
        return { rows: [{ id: 'batch-1' }], rowCount: 1 };
      }
      if (sql.includes('insert into public.employee_import_rows')) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unclassified query: ${sql}`);
    }),
  };
  const withTransaction = jest.fn(
    (work: (client: PoolClient) => Promise<unknown>) =>
      work(tx as unknown as PoolClient),
  );
  const pg = { withTransaction } as unknown as PgPoolFactory;
  return { pg, calls, withTransaction };
}

function serviceFor(pg: PgPoolFactory) {
  return new EmployeeImportCommitService(pg, {} as never, {} as never);
}

let runSpy: jest.SpyInstance;

beforeEach(() => {
  runSpy = jest
    .spyOn(EmployeeImportRunner.prototype, 'run')
    .mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('EmployeeImportCommitService.start — new batch and replay', () => {
  it('stores the batch and launches the background run with pending rows and the captured channel', async () => {
    const { pg, calls } = fakePg();
    const service = serviceFor(pg);

    const result = await service.start(user, dto(), 'key-1', 'dev');

    expect(result).toEqual({
      batchId: 'batch-1',
      total: 2,
      pending: 1,
      skipped: 1,
    });
    expect(calls[0].sql).toContain('attendance_lock_tenant');
    expect(calls[0].params).toEqual(['tenant-A']);
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(runSpy.mock.calls[0][0]).toMatchObject({
      batchId: 'batch-1',
      caller: user,
      tenantId: 'tenant-A',
      inviteMode: 'now',
      clientChannel: 'dev',
      today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
    expect(runSpy.mock.calls[0][0].rows).toHaveLength(1);
    expect(runSpy.mock.calls[0][0].rows[0].rowNumber).toBe(2);
    const rowsInsert = calls.find((c) =>
      c.sql.includes('insert into public.employee_import_rows'),
    );
    expect(rowsInsert?.params?.[6]).toEqual([null, null]);
  });

  it('passes later mode and absent channel through to the run, storing pending SMS as not_sent', async () => {
    const { pg, calls } = fakePg();
    const service = serviceFor(pg);

    const result = await service.start(
      user,
      dto({ inviteMode: 'later', rows: [VALID_ROW] as ImportRowDto[] }),
      'key-2',
      undefined,
    );

    expect(result).toEqual({
      batchId: 'batch-1',
      total: 1,
      pending: 1,
      skipped: 0,
    });
    expect(runSpy.mock.calls[0][0]).toMatchObject({
      inviteMode: 'later',
      clientChannel: undefined,
    });
    const rowsInsert = calls.find((c) =>
      c.sql.includes('insert into public.employee_import_rows'),
    );
    expect(rowsInsert?.params?.[6]).toEqual(['not_sent']);
  });

  it('replays the earlier batch for the same key and same data, without launching a run', async () => {
    const body = dto();
    const { pg, calls } = fakePg({
      prior: {
        id: 'batch-9',
        total_rows: 5,
        skipped_count: 2,
        request_hash: hashOf(body),
      },
    });
    const service = serviceFor(pg);

    const result = await service.start(user, body, 'key-1');

    expect(result).toEqual({
      batchId: 'batch-9',
      total: 5,
      pending: 3,
      skipped: 2,
    });
    expect(runSpy).not.toHaveBeenCalled();
    expect(
      calls.some((c) =>
        c.sql.includes('insert into public.employee_import_batches'),
      ),
    ).toBe(false);
    const lookup = calls.find((c) =>
      c.sql.includes('idempotency_key = $2::uuid'),
    );
    expect(lookup?.params).toEqual(['tenant-A', 'key-1']);
  });

  it.each([
    ['fileName', dto({ fileName: 'other.xlsx' })],
    [
      'rows',
      dto({
        rows: [
          { rowNumber: 2, fullName: 'Other Person', mobile: '9222222222' },
          BAD_ROW,
        ] as ImportRowDto[],
      }),
    ],
    ['inviteMode', dto({ inviteMode: 'later' })],
  ])(
    'answers 422 IDEMPOTENCY_KEY_REUSED when the same key carries different %s',
    async (_field, changed) => {
      const { pg } = fakePg({
        prior: {
          id: 'batch-9',
          total_rows: 5,
          skipped_count: 2,
          request_hash: hashOf(dto()),
        },
      });
      const service = serviceFor(pg);

      const err = await service
        .start(user, changed, 'key-1')
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(UnprocessableEntityException);
      expect((err as UnprocessableEntityException).getResponse()).toMatchObject(
        {
          error_code: 'IDEMPOTENCY_KEY_REUSED',
        },
      );
      expect(runSpy).not.toHaveBeenCalled();
    },
  );

  it('refuses a second import while another batch is running with 409 IMPORT_ALREADY_RUNNING', async () => {
    const { pg, calls } = fakePg({ running: 1 });
    const service = serviceFor(pg);

    const err = await service
      .start(user, dto(), 'key-1')
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      error_code: 'IMPORT_ALREADY_RUNNING',
      message:
        'Another employee import is already running. Please wait until it finishes.',
    });
    expect(runSpy).not.toHaveBeenCalled();
    expect(
      calls.some((c) =>
        c.sql.includes('insert into public.employee_import_batches'),
      ),
    ).toBe(false);
  });

  it('refuses a caller with no company before opening a transaction', async () => {
    const { pg, withTransaction } = fakePg();
    const service = serviceFor(pg);

    await expect(
      service.start({ ...user, tenantId: null }, dto(), 'key-1'),
    ).rejects.toMatchObject({ status: 400 });
    expect(withTransaction).not.toHaveBeenCalled();
  });
});
