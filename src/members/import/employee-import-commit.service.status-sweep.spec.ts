import { Logger, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { Role } from '../../common/enums/role.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import { EmployeeImportCommitService } from './employee-import-commit.service';
import { INTERRUPTED_ISSUE } from './employee-import-errors';
import { EmployeeImportRunner } from './employee-import-runner';
import type { CommitImportDto } from './dto/commit-import.dto';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function serviceFor(pg: PgPoolFactory) {
  return new EmployeeImportCommitService(pg, {} as never, {} as never);
}

function fakePg(handler: (sql: string, params?: unknown[]) => unknown) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return handler(sql, params);
    }),
  };
  const withTransaction = jest.fn(
    (work: (client: PoolClient) => Promise<unknown>) =>
      work(tx as unknown as PoolClient),
  );
  return { pg: { withTransaction } as unknown as PgPoolFactory, calls };
}

describe('EmployeeImportCommitService.status', () => {
  const batchRow = {
    id: 'batch-1',
    status: 'done',
    file_name: 'team.xlsx',
    invite_mode: 'now',
    total_rows: 2,
    created_count: 1,
    failed_count: 1,
    skipped_count: 0,
    finished_at: new Date('2026-12-01T10:00:00.000Z'),
  };
  const rowRows = [
    {
      row_number: 2,
      employee_name: 'Asha',
      status: 'created',
      issue: null,
      sms_status: 'sent',
    },
    {
      row_number: 3,
      employee_name: 'Ravi',
      status: 'failed',
      issue: 'Bad mobile',
      sms_status: null,
    },
  ];

  it('reads one tenant-scoped batch with its per-row outcomes', async () => {
    const { pg, calls } = fakePg((sql) => {
      if (sql.includes('from public.employee_import_batches')) {
        return { rows: [batchRow], rowCount: 1 };
      }
      if (sql.includes('from public.employee_import_rows')) {
        return { rows: rowRows, rowCount: 2 };
      }
      throw new Error(`unclassified query: ${sql}`);
    });

    const result = await serviceFor(pg).status(user, 'batch-1');

    expect(result).toEqual({
      batchId: 'batch-1',
      status: 'done',
      fileName: 'team.xlsx',
      inviteMode: 'now',
      total: 2,
      created: 1,
      failed: 1,
      skipped: 0,
      finishedAt: '2026-12-01T10:00:00.000Z',
      rows: [
        {
          rowNumber: 2,
          name: 'Asha',
          status: 'created',
          issue: null,
          smsStatus: 'sent',
        },
        {
          rowNumber: 3,
          name: 'Ravi',
          status: 'failed',
          issue: 'Bad mobile',
          smsStatus: null,
        },
      ],
    });
    expect(calls[0].params).toEqual(['batch-1', 'tenant-A']);
  });

  it('answers 404 RESOURCE_NOT_FOUND for an unknown or other-company batch', async () => {
    const { pg, calls } = fakePg(() => ({ rows: [], rowCount: 0 }));

    const err = await serviceFor(pg)
      .status(user, 'batch-x')
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(NotFoundException);
    expect((err as NotFoundException).getResponse()).toMatchObject({
      error_code: 'RESOURCE_NOT_FOUND',
      message: 'Not found',
    });
    expect(calls).toHaveLength(1);
  });

  it('refuses a caller with no company before reading the batch', async () => {
    const { pg, calls } = fakePg(() => ({ rows: [], rowCount: 0 }));

    await expect(
      serviceFor(pg).status({ ...user, tenantId: null }, 'batch-1'),
    ).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });
});

describe('EmployeeImportCommitService.sweepStale', () => {
  it('interrupts only stale running batches and counts those it moved', async () => {
    // First stale id interrupts, second does not (heartbeat moved meanwhile).
    let interruptCall = 0;
    const custom = fakePg((sql) => {
      if (sql.includes("where status = 'running' and heartbeat_at")) {
        return { rows: [{ id: 'b-1' }, { id: 'b-2' }], rowCount: 2 };
      }
      if (sql.includes("set status = 'interrupted'")) {
        interruptCall += 1;
        return interruptCall === 1
          ? { rowCount: 1, rows: [{ id: 'b-1' }] }
          : { rowCount: 0, rows: [] };
      }
      if (sql.includes("set status = 'failed', issue = $2")) {
        return { rowCount: 2, rows: [] };
      }
      return { rowCount: 1, rows: [] };
    });

    const swept = await serviceFor(custom.pg).sweepStale();

    expect(swept).toBe(1);
    const interrupts = custom.calls.filter((c) =>
      c.sql.includes("set status = 'interrupted'"),
    );
    expect(interrupts).toHaveLength(2);
    expect(interrupts[0].params).toEqual(['b-1', true]);
    expect(interrupts[1].params).toEqual(['b-2', true]);
    const rowFail = custom.calls.find((c) =>
      c.sql.includes("set status = 'failed', issue = $2"),
    );
    expect(rowFail?.params).toEqual(['b-1', INTERRUPTED_ISSUE]);
  });

  it('answers zero and interrupts nothing when no batch is stale', async () => {
    const { pg, calls } = fakePg(() => ({ rows: [], rowCount: 0 }));

    await expect(serviceFor(pg).sweepStale()).resolves.toBe(0);
    expect(calls).toHaveLength(1);
  });
});

describe('EmployeeImportCommitService lifecycle', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function bareService() {
    const { pg } = fakePg(() => ({ rows: [], rowCount: 0 }));
    return serviceFor(pg);
  }

  it('sweeps at boot and every minute, and stops the timer on destroy', async () => {
    const service = bareService();
    const sweep = jest.spyOn(service, 'sweepStale').mockResolvedValue(0);
    const stop = jest
      .spyOn(EmployeeImportRunner.prototype, 'stop')
      .mockImplementation(() => undefined);

    service.onModuleInit();
    expect(sweep).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(60_000);
    expect(sweep).toHaveBeenCalledTimes(2);

    await service.onModuleDestroy();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(120_000);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it('logs a failed boot sweep instead of throwing', async () => {
    const service = bareService();
    jest
      .spyOn(service, 'sweepStale')
      .mockRejectedValueOnce(new Error('pool down'));
    const logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    try {
      service.onModuleInit();
      await Promise.resolve();
      await Promise.resolve();
      expect(logError).toHaveBeenCalledWith(
        expect.stringContaining('Import sweep failed: Error'),
      );
    } finally {
      await service.onModuleDestroy();
    }
  });

  it('stops the runner and waits for active runs before destroy resolves', async () => {
    const { pg } = fakePg((sql) => {
      if (sql.includes('attendance_lock_tenant'))
        return { rows: [], rowCount: 0 };
      if (sql.includes('idempotency_key = $2::uuid')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("status = 'running'") && sql.includes('select 1')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('from public.attendance_offices')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('from public.skills where is_active')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('from public.memberships m')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('insert into public.employee_import_batches')) {
        return { rows: [{ id: 'batch-1' }], rowCount: 1 };
      }
      if (sql.includes('insert into public.employee_import_rows')) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unclassified query: ${sql}`);
    });
    const service = serviceFor(pg);
    let finishRun!: () => void;
    const runPromise = new Promise<void>((resolve) => {
      finishRun = resolve;
    });
    jest
      .spyOn(EmployeeImportRunner.prototype, 'run')
      .mockReturnValue(runPromise);
    const stop = jest
      .spyOn(EmployeeImportRunner.prototype, 'stop')
      .mockImplementation(() => undefined);

    await service.start(
      user,
      {
        fileName: 'empty.xlsx',
        inviteMode: 'now',
        rows: [],
      } as CommitImportDto,
      'key-empty',
    );
    let settled = false;
    const destroying = service.onModuleDestroy().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(stop).toHaveBeenCalled();

    finishRun();
    await destroying;
    expect(settled).toBe(true);
  });
});
