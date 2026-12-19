import { InternalServerErrorException, Logger } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { StorageService } from '../storage/storage.service';
import { AdminReportsService } from './admin-reports.service';

type Call = { method: string; args: unknown[] };

function makeList(outcome: { data?: unknown; error?: unknown }) {
  const calls: Call[] = [];
  const from = jest.fn((table: string) => {
    if (table !== 'attachment_reports')
      throw new Error(`unexpected table ${table}`);
    const builder: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'order', 'limit']) {
      builder[method] = (...args: unknown[]) => {
        calls.push({ method, args });
        return builder;
      };
    }
    builder.returns = jest.fn(() => {
      calls.push({ method: 'returns', args: [] });
      return Promise.resolve({
        data: outcome.data ?? null,
        error: outcome.error ?? null,
      });
    });
    return builder;
  });
  const storage = { getPresignedReadUrl: jest.fn() };
  const service = new AdminReportsService(
    { createAdmin: () => ({ from }) } as unknown as SupabaseClientFactory,
    storage as unknown as StorageService,
  );
  return { service, calls, storage };
}

const queueRow = {
  id: 'report-1',
  reason: 'inappropriate',
  note: 'blurry',
  status: 'open',
  created_at: '2026-12-01T00:00:00.000Z',
  attachment_id: 'att-1',
  attachments: {
    job_id: 'job-1',
    r2_key: 'jobs/job-1/photo.jpg',
    hidden_at: null,
  },
};

describe('AdminReportsService.list', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('lists open reports by default, signs each photo and isolates one signing failure', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service, calls, storage } = makeList({
      data: [
        queueRow,
        {
          ...queueRow,
          id: 'report-2',
          attachment_id: 'att-2',
          attachments: {
            job_id: 'job-2',
            r2_key: 'jobs/job-2/photo.jpg',
            hidden_at: '2026-12-02T00:00:00.000Z',
          },
        },
      ],
      error: null,
    });
    storage.getPresignedReadUrl
      .mockResolvedValueOnce('https://signed/photo-1')
      .mockRejectedValueOnce(new Error('storage down'));

    const result = await service.list();

    expect(result).toEqual([
      {
        id: 'report-1',
        jobId: 'job-1',
        attachmentId: 'att-1',
        reason: 'inappropriate',
        note: 'blurry',
        status: 'open',
        photoHidden: false,
        photoUrl: 'https://signed/photo-1',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'report-2',
        jobId: 'job-2',
        attachmentId: 'att-2',
        reason: 'inappropriate',
        note: 'blurry',
        status: 'open',
        photoHidden: true,
        photoUrl: null,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    expect(storage.getPresignedReadUrl).toHaveBeenCalledWith(
      'jobs/job-1/photo.jpg',
      3600,
    );
    expect(storage.getPresignedReadUrl).toHaveBeenCalledWith(
      'jobs/job-2/photo.jpg',
      3600,
    );
    expect(logger).toHaveBeenCalledWith('Failed to sign reported photo URL', {
      reportId: 'report-2',
      error: 'storage down',
    });
    expect(calls.find((c) => c.method === 'select')?.args[0]).toContain(
      'attachments!inner',
    );
    expect(calls.find((c) => c.method === 'eq')?.args).toEqual([
      'status',
      'open',
    ]);
    expect(calls.find((c) => c.method === 'order')?.args).toEqual([
      'created_at',
      { ascending: true },
    ]);
    expect(calls.find((c) => c.method === 'limit')?.args).toEqual([50]);
  });

  it('filters by an explicit status and treats a null page as empty', async () => {
    const { service, calls, storage } = makeList({ data: null, error: null });

    await expect(service.list('dismissed')).resolves.toEqual([]);
    expect(calls.find((c) => c.method === 'eq')?.args).toEqual([
      'status',
      'dismissed',
    ]);
    expect(storage.getPresignedReadUrl).not.toHaveBeenCalled();
  });

  it('throws a 500 and logs when the queue query fails', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service } = makeList({ data: null, error: { code: '08006' } });

    const error = await service.list().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to load reports',
    });
    expect(logger).toHaveBeenCalledWith('Failed to load photo report queue:', {
      error: { code: '08006' },
    });
  });
});
