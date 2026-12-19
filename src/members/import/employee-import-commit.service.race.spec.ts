import { ConflictException } from '@nestjs/common';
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

const dto = (over: Partial<CommitImportDto> = {}): CommitImportDto => ({
  fileName: 'team.xlsx',
  inviteMode: 'now',
  rows: [
    { rowNumber: 2, fullName: 'Asha Rao', mobile: '9111111111' },
  ] as ImportRowDto[],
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

const raceError = (constraint: string) =>
  Object.assign(new Error('duplicate key'), {
    code: '23505',
    constraint,
  });

function serviceFor(withTransaction: jest.Mock) {
  return new EmployeeImportCommitService(
    { withTransaction } as unknown as PgPoolFactory,
    {} as never,
    {} as never,
  );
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

describe('EmployeeImportCommitService.start — parallel race errors', () => {
  it('maps the one-running unique race to 409 IMPORT_ALREADY_RUNNING', async () => {
    const withTransaction = jest
      .fn()
      .mockRejectedValueOnce(
        raceError('employee_import_batches_one_running_idx'),
      );
    const service = serviceFor(withTransaction);

    const err = await service
      .start(user, dto(), 'key-1')
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      error_code: 'IMPORT_ALREADY_RUNNING',
    });
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(runSpy).not.toHaveBeenCalled();
  });

  it('answers a parallel idempotency-key race with the winner batch when the hash matches', async () => {
    const body = dto();
    const prior = {
      id: 'batch-race',
      total_rows: 4,
      skipped_count: 1,
      request_hash: hashOf(body),
    };
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const tx = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes('idempotency_key = $2::uuid')) {
          return { rows: [prior], rowCount: 1 };
        }
        throw new Error(`unclassified query: ${sql}`);
      }),
    };
    const withTransaction = jest
      .fn()
      .mockRejectedValueOnce(
        raceError('employee_import_batches_idempotency_key'),
      )
      .mockImplementationOnce(
        (work: (client: PoolClient) => Promise<unknown>) =>
          work(tx as unknown as PoolClient),
      );
    const service = serviceFor(withTransaction);

    await expect(service.start(user, body, 'key-1')).resolves.toEqual({
      batchId: 'batch-race',
      total: 4,
      pending: 3,
      skipped: 1,
    });
    expect(withTransaction).toHaveBeenCalledTimes(2);
    expect(calls[0].params).toEqual(['tenant-A', 'key-1']);
    expect(runSpy).not.toHaveBeenCalled();
  });

  it('answers a parallel idempotency-key race with 422 when the hash differs', async () => {
    const prior = {
      id: 'batch-race',
      total_rows: 4,
      skipped_count: 1,
      request_hash: hashOf(dto()),
    };
    const tx = {
      query: jest.fn(() => ({ rows: [prior], rowCount: 1 })),
    };
    const withTransaction = jest
      .fn()
      .mockRejectedValueOnce(
        raceError('employee_import_batches_idempotency_key'),
      )
      .mockImplementationOnce(
        (work: (client: PoolClient) => Promise<unknown>) =>
          work(tx as unknown as PoolClient),
      );
    const service = serviceFor(withTransaction);

    await expect(
      service.start(user, dto({ fileName: 'different.xlsx' }), 'key-1'),
    ).rejects.toMatchObject({ status: 422 });
  });

  it('rethrows the unique error when no prior batch can be found for the key', async () => {
    const err = raceError('employee_import_batches_idempotency_key');
    const tx = { query: jest.fn(() => ({ rows: [], rowCount: 0 })) };
    const withTransaction = jest
      .fn()
      .mockRejectedValueOnce(err)
      .mockImplementationOnce(
        (work: (client: PoolClient) => Promise<unknown>) =>
          work(tx as unknown as PoolClient),
      );
    const service = serviceFor(withTransaction);

    await expect(service.start(user, dto(), 'key-1')).rejects.toMatchObject({
      code: '23505',
    });
  });

  it('rethrows unrelated unique and non-unique database errors untouched', async () => {
    for (const err of [
      raceError('some_other_unique_index'),
      new Error('connection lost'),
    ]) {
      const withTransaction = jest.fn().mockRejectedValueOnce(err);
      const service = serviceFor(withTransaction);

      await expect(service.start(user, dto(), 'key-1')).rejects.toMatchObject({
        message: err.message,
      });
      expect(runSpy).not.toHaveBeenCalled();
    }
  });
});
