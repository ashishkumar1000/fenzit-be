import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseClientFactory } from '../../common/factories/supabase-client.factory';
import { ReportRegistry } from '../registry/report-registry';
import { ReportPipelineService } from './report-pipeline.service';
import { ReportQueueService } from '../report-queue.service';
import { ReportWorker } from './report-worker';
import { ReportRequestStatus } from '../enums/report-status.enum';
import type { ReportRequestRow } from '../report-response.model';

const CONFIG: Record<string, number> = {
  REPORT_POLL_INTERVAL_SECONDS: 5,
  REPORT_LEASE_SECONDS: 300,
  REPORT_WORKER_CONCURRENCY: 1,
  REPORT_MAX_ATTEMPTS: 3,
};

const ROW: ReportRequestRow = {
  id: '00000000-0000-4000-8000-0000000000e1',
  tenant_id: 'tenant-uuid',
  requested_by: 'owner-uuid',
  report_type: 'technician_job_activity',
  params: {
    start_date: '2026-09-01',
    end_date: '2026-09-07',
    technician_ids: [],
    office_ids: [],
  },
  status: ReportRequestStatus.QUEUED,
  attempt_count: 0,
  locked_until: null,
  r2_key: null,
  file_size_bytes: null,
  error_code: null,
  created_at: '2026-09-20T10:00:00.000Z',
  completed_at: null,
};

function candidateQb(result: { data: unknown; error: unknown }) {
  const qb: Record<string, jest.Mock> & { then: jest.Mock } = {} as never;
  for (const m of ['select', 'eq', 'lt', 'not', 'order', 'limit']) {
    qb[m] = jest.fn().mockReturnValue(qb);
  }
  qb.then = jest.fn((resolve: (v: unknown) => unknown) => resolve(result));
  return qb;
}

function updateQb(result: { data: unknown; error: unknown }) {
  const qb: Record<string, jest.Mock> & { then: jest.Mock } = {} as never;
  for (const m of ['update', 'eq', 'lt', 'select']) {
    qb[m] = jest.fn().mockReturnValue(qb);
  }
  qb.then = jest.fn((resolve: (v: unknown) => unknown) => resolve(result));
  return qb;
}

function candidateAdmin(options: {
  queued: { data: unknown; error: unknown };
  stranded?: { data: unknown; error: unknown };
  claim?: { data: unknown; error: unknown };
  readRow?: { data: unknown; error: unknown };
}) {
  let candidateRead = 0;
  const from = jest.fn((table: string) => {
    if (table !== 'report_requests') {
      throw new Error(`unexpected table ${table}`);
    }
    return {
      select: jest.fn((cols: string) => {
        if (cols === '*') {
          const maybeSingle = jest
            .fn()
            .mockResolvedValue(options.readRow ?? { data: null, error: null });
          const eq = jest.fn().mockReturnValue({ maybeSingle });
          return { eq };
        }
        candidateRead += 1;
        return candidateQb(
          candidateRead === 1
            ? options.queued
            : (options.stranded ?? { data: [], error: null }),
        );
      }),
      update: jest.fn(() =>
        updateQb(options.claim ?? { data: [], error: null }),
      ),
    };
  });
  return { from } as unknown as SupabaseClient;
}

describe('ReportWorker — candidate/read failures', () => {
  let worker: ReportWorker;
  let factory: jest.Mocked<SupabaseClientFactory>;
  let pipeline: { run: jest.Mock };

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-09-20T10:00:00.000Z'));
    const mockFactory = { create: jest.fn(), createAdmin: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReportWorker,
        { provide: SupabaseClientFactory, useValue: mockFactory },
        { provide: ReportPipelineService, useValue: { run: jest.fn() } },
        {
          provide: ReportRegistry,
          useValue: { get: jest.fn(() => undefined) },
        },
        {
          provide: ConfigService,
          useValue: { get: jest.fn((key: string) => CONFIG[key]) },
        },
        {
          provide: ReportQueueService,
          useValue: {
            pausedTenantIds: jest.fn().mockResolvedValue(new Set()),
          },
        },
      ],
    }).compile();
    worker = module.get(ReportWorker);
    factory = module.get(SupabaseClientFactory);
    pipeline = module.get(ReportPipelineService);
  });

  afterEach(() => {
    worker.onModuleDestroy();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  async function tickOnce() {
    await jest.advanceTimersByTimeAsync(
      CONFIG.REPORT_POLL_INTERVAL_SECONDS * 1000,
    );
  }

  it('logs a failed tick when the queued candidate read errors', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    factory.createAdmin.mockReturnValue(
      candidateAdmin({
        queued: { data: null, error: { message: 'queued read failed' } },
      }),
    );
    worker.onApplicationBootstrap();
    await tickOnce();

    expect(error).toHaveBeenCalledWith('Report worker tick failed:', {
      message: 'queued read failed',
    });
    expect(pipeline.run).not.toHaveBeenCalled();
  });

  it('logs a failed tick when the stranded candidate read errors', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const admin = candidateAdmin({
      queued: { data: [], error: null },
      stranded: { data: null, error: { message: 'stranded read failed' } },
    });
    factory.createAdmin.mockReturnValue(admin);
    worker.onApplicationBootstrap();
    await tickOnce();

    expect(error).toHaveBeenCalledWith('Report worker tick failed:', {
      message: 'stranded read failed',
    });
    expect(pipeline.run).not.toHaveBeenCalled();
  });

  it('logs a job failure when the terminal row re-read errors', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    pipeline.run.mockResolvedValue(undefined);
    const admin = candidateAdmin({
      queued: { data: [{ id: ROW.id, attempt_count: 0 }], error: null },
      claim: { data: [ROW], error: null },
      readRow: { data: null, error: { message: 'read-back failed' } },
    });
    factory.createAdmin.mockReturnValue(admin);
    worker.onApplicationBootstrap();
    await tickOnce();

    expect(pipeline.run).toHaveBeenCalledWith(ROW);
    expect(error).toHaveBeenCalledWith('Report job failed:', {
      message: 'read-back failed',
    });
  });
});
