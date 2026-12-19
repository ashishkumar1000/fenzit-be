import {
  ConflictException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { StorageService } from '../storage/storage.service';
import { AdminReportsService } from './admin-reports.service';

type Outcome = { data?: unknown; error?: unknown };
type Call = { table: string; index: number; method: string; args: unknown[] };

function makeService(queues: Record<string, Outcome[]>) {
  const calls: Call[] = [];
  const counts: Record<string, number> = {};
  const from = jest.fn((table: string) => {
    const queue = queues[table];
    if (!queue) throw new Error(`unexpected table ${table}`);
    const index = counts[table] ?? 0;
    counts[table] = index + 1;
    const outcome = queue[index];
    if (!outcome) throw new Error(`no response queued for ${table}#${index}`);
    const result = { data: outcome.data ?? null, error: outcome.error ?? null };
    const builder: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'update', 'is', 'neq']) {
      builder[method] = (...args: unknown[]) => {
        calls.push({ table, index, method, args });
        return builder;
      };
    }
    builder.maybeSingle = () => {
      calls.push({ table, index, method: 'maybeSingle', args: [] });
      return Promise.resolve(result);
    };
    builder.then = (
      resolve: (v: unknown) => unknown,
      reject?: (e: unknown) => unknown,
    ) => Promise.resolve(result).then(resolve, reject);
    return builder;
  });
  const service = new AdminReportsService(
    { createAdmin: () => ({ from }) } as unknown as SupabaseClientFactory,
    { getPresignedReadUrl: jest.fn() } as unknown as StorageService,
  );
  return { service, calls };
}

const reviewer: RequestUser = {
  userId: 'admin-1',
  tenantId: null,
  role: null,
  platformAdmin: true,
  rawJwt: 'jwt',
};

const report = {
  data: {
    id: 'report-1',
    status: 'open',
    attachment_id: 'att-1',
    attachments: { job_id: 'job-1' },
  },
  error: null,
};

function argsOf(calls: Call[], table: string, method: string, index?: number) {
  return calls
    .filter(
      (c) =>
        c.table === table &&
        c.method === method &&
        (index === undefined || c.index === index),
    )
    .map((c) => c.args);
}

describe('AdminReportsService.resolve', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('dismisses an open report and records the reviewer', async () => {
    const { service, calls } = makeService({
      attachment_reports: [report, { data: { id: 'report-1' }, error: null }],
    });

    await expect(
      service.resolve(reviewer, 'report-1', 'dismiss'),
    ).resolves.toEqual({ id: 'report-1', status: 'dismissed' });

    expect(argsOf(calls, 'attachment_reports', 'update')).toHaveLength(1);
    expect(argsOf(calls, 'attachment_reports', 'update')[0][0]).toMatchObject({
      status: 'dismissed',
      reviewed_by: reviewer.userId,
      reviewed_at: expect.any(String),
    });
    expect(calls.some((c) => c.table === 'attachments')).toBe(false);
    expect(calls.some((c) => c.table === 'jobs')).toBe(false);
  });

  it('hides the photo, bumps the job, settles sibling reports, then claims the report', async () => {
    const { service, calls } = makeService({
      attachment_reports: [
        report,
        { data: null, error: null },
        { data: { id: 'report-1' }, error: null },
      ],
      attachments: [{ data: null, error: null }],
      jobs: [{ data: null, error: null }],
    });

    await expect(
      service.resolve(reviewer, 'report-1', 'hide'),
    ).resolves.toEqual({ id: 'report-1', status: 'hidden' });

    expect(argsOf(calls, 'attachments', 'update')[0][0]).toMatchObject({
      hidden_at: expect.any(String),
    });
    expect(argsOf(calls, 'attachments', 'eq')).toEqual([['id', 'att-1']]);
    expect(argsOf(calls, 'attachments', 'is')).toEqual([['hidden_at', null]]);
    expect(argsOf(calls, 'jobs', 'update')[0][0]).toMatchObject({
      updated_at: expect.any(String),
    });
    expect(argsOf(calls, 'jobs', 'eq')).toEqual([['id', 'job-1']]);
    expect(
      argsOf(calls, 'attachment_reports', 'update', 1)[0][0],
    ).toMatchObject({
      status: 'hidden',
      reviewed_by: reviewer.userId,
      reviewed_at: expect.any(String),
    });
    expect(argsOf(calls, 'attachment_reports', 'eq', 1)).toEqual([
      ['attachment_id', 'att-1'],
      ['status', 'open'],
    ]);
    expect(argsOf(calls, 'attachment_reports', 'neq', 1)).toEqual([
      ['id', 'report-1'],
    ]);
    expect(
      argsOf(calls, 'attachment_reports', 'update', 2)[0][0],
    ).toMatchObject({
      status: 'hidden',
      reviewed_by: reviewer.userId,
    });
    expect(argsOf(calls, 'attachment_reports', 'eq', 2)).toEqual([
      ['id', 'report-1'],
      ['status', 'open'],
    ]);
  });

  it('throws 404 when the report does not exist', async () => {
    const { service, calls } = makeService({
      attachment_reports: [{ data: null, error: null }],
    });

    const error = await service
      .resolve(reviewer, 'missing', 'dismiss')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toEqual({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'Report not found',
    });
    expect(argsOf(calls, 'attachment_reports', 'update')).toEqual([]);
  });

  it('throws 409 when the report is already resolved', async () => {
    const { service } = makeService({
      attachment_reports: [
        { data: { ...report.data, status: 'hidden' }, error: null },
      ],
    });

    const error = await service
      .resolve(reviewer, 'report-1', 'hide')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual({
      error_code: ErrorCode.REPORT_ALREADY_RESOLVED,
      message: 'Report already resolved',
    });
  });

  it('throws 500 and logs when the read fails', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service } = makeService({
      attachment_reports: [{ data: null, error: { code: '57014' } }],
    });

    const error = await service
      .resolve(reviewer, 'report-1', 'dismiss')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to resolve report',
    });
    expect(logger).toHaveBeenCalledWith('Failed to read report for resolve:', {
      error: { code: '57014' },
    });
  });

  it.each<[string, string, Record<string, Outcome[]>, (c: Call[]) => boolean]>([
    [
      'hiding the attachment fails',
      'Failed to hide photo',
      {
        attachment_reports: [report],
        attachments: [{ data: null, error: { code: '08006' } }],
      },
      (calls) => calls.some((c) => c.table === 'jobs'),
    ],
    [
      'touching the job fails',
      'Failed to hide photo',
      {
        attachment_reports: [report],
        attachments: [{ data: null, error: null }],
        jobs: [{ data: null, error: { code: '08006' } }],
      },
      (calls) => calls.some((c) => c.index === 1),
    ],
    [
      'settling sibling reports fails',
      'Failed to resolve report',
      {
        attachment_reports: [report, { data: null, error: { code: '08006' } }],
        attachments: [{ data: null, error: null }],
        jobs: [{ data: null, error: null }],
      },
      (calls) => calls.some((c) => c.index === 2),
    ],
  ])(
    'stops the hide sequence when %s',
    async (_name, message, queues, blocked) => {
      const { service, calls } = makeService(queues);

      const error = await service
        .resolve(reviewer, 'report-1', 'hide')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getResponse()).toEqual({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message,
      });
      expect(blocked(calls)).toBe(false);
    },
  );

  it('throws 500 and logs when the claim write fails', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service } = makeService({
      attachment_reports: [report, { data: null, error: { code: '08006' } }],
    });

    const error = await service
      .resolve(reviewer, 'report-1', 'dismiss')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect(logger).toHaveBeenCalledWith('Failed to settle report:', {
      error: { code: '08006' },
    });
  });

  it('throws 409 when another reviewer claims the report between read and write', async () => {
    const { service } = makeService({
      attachment_reports: [report, { data: null, error: null }],
    });

    const error = await service
      .resolve(reviewer, 'report-1', 'dismiss')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual({
      error_code: ErrorCode.REPORT_ALREADY_RESOLVED,
      message: 'Report already resolved',
    });
  });
});
