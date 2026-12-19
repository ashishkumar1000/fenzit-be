import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { AttachmentReportsService } from './attachment-reports.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const EMPLOYEE: RequestUser = {
  ...OWNER,
  userId: 'tech-1',
  role: Role.EMPLOYEE,
};

const JOB_ID = 'job-uuid';
const ATTACHMENT_ID = 'attachment-uuid';

const REPORT_ROW = {
  id: 'report-uuid',
  attachment_id: ATTACHMENT_ID,
  reason: 'inappropriate',
  status: 'open',
  created_at: '2026-09-01T10:00:00Z',
};

const DTO = { reason: 'inappropriate' as const };

type RecordedCall = { method: string; args: unknown[] };

function chain(result: unknown, calls: RecordedCall[] = []) {
  const node: Record<string, jest.Mock> = {};
  for (const method of ['select', 'eq', 'is', 'insert']) {
    node[method] = jest.fn((...args: unknown[]) => {
      if (method === 'eq' || method === 'is') {
        calls.push({ method, args });
      }
      return node;
    });
  }
  node['single'] = jest.fn().mockResolvedValue(result);
  node['maybeSingle'] = jest.fn().mockResolvedValue(result);
  return node;
}

describe('AttachmentReportsService', () => {
  let service: AttachmentReportsService;
  let handlers: {
    job: jest.Mock;
    attachment: jest.Mock;
    insert: jest.Mock;
    existing: jest.Mock;
  };
  let calls: {
    job: RecordedCall[];
    attachment: RecordedCall[];
    insert: RecordedCall[];
    existing: RecordedCall[];
  };

  beforeEach(() => {
    calls = { job: [], attachment: [], insert: [], existing: [] };
    handlers = {
      job: jest.fn(),
      attachment: jest.fn(),
      insert: jest.fn(),
      existing: jest.fn(),
    };
    const from = jest.fn((table: string) => {
      if (table === 'jobs') return { select: handlers.job };
      if (table === 'attachments') return { select: handlers.attachment };
      if (table === 'attachment_reports') {
        return {
          insert: handlers.insert,
          select: handlers.existing,
        };
      }
      throw new Error(`unexpected table ${table}`);
    });
    const factory = {
      createAdmin: jest.fn().mockReturnValue({ from }),
    } as unknown as SupabaseClientFactory;
    service = new AttachmentReportsService(factory);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const stub = (overrides: {
    job?: unknown;
    attachment?: unknown;
    insert?: unknown;
    existing?: unknown;
  }) => {
    handlers.job.mockReturnValue(
      chain(
        overrides.job ?? {
          data: { id: JOB_ID, technician_id: 'tech-1' },
          error: null,
        },
        calls.job,
      ),
    );
    handlers.attachment.mockReturnValue(
      chain(
        overrides.attachment ?? {
          data: { id: ATTACHMENT_ID },
          error: null,
        },
        calls.attachment,
      ),
    );
    handlers.insert.mockReturnValue(
      chain(
        overrides.insert ?? { data: REPORT_ROW, error: null },
        calls.insert,
      ),
    );
    handlers.existing.mockReturnValue(
      chain(
        overrides.existing ?? { data: REPORT_ROW, error: null },
        calls.existing,
      ),
    );
  };

  it('refuses a caller with no company before any database read', async () => {
    await expect(
      service.report({ ...OWNER, tenantId: null }, JOB_ID, ATTACHMENT_ID, DTO),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(handlers.job).not.toHaveBeenCalled();
  });

  it('maps a job read failure to a 500, never a 404', async () => {
    stub({ job: { data: null, error: { message: 'db down' } } });
    await expect(
      service.report(OWNER, JOB_ID, ATTACHMENT_ID, DTO),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('answers 404 when the job is missing or belongs to another company', async () => {
    stub({ job: { data: null, error: null } });
    await expect(
      service.report(OWNER, JOB_ID, ATTACHMENT_ID, DTO),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses an employee reporting a job assigned to someone else', async () => {
    stub({
      job: { data: { id: JOB_ID, technician_id: 'tech-2' }, error: null },
    });
    await expect(
      service.report(EMPLOYEE, JOB_ID, ATTACHMENT_ID, DTO),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(handlers.attachment).not.toHaveBeenCalled();
  });

  it('allows the assigned employee to report the photo', async () => {
    stub({});
    const result = await service.report(EMPLOYEE, JOB_ID, ATTACHMENT_ID, {
      reason: 'inappropriate',
      note: '  looks wrong  ',
    });
    expect(result.created).toBe(true);
    expect(result.report.id).toBe('report-uuid');
    expect(calls.job).toEqual([
      { method: 'eq', args: ['id', JOB_ID] },
      { method: 'eq', args: ['tenant_id', 'tenant-uuid'] },
    ]);
    expect(calls.attachment).toEqual([
      { method: 'eq', args: ['id', ATTACHMENT_ID] },
      { method: 'eq', args: ['job_id', JOB_ID] },
      { method: 'eq', args: ['tenant_id', 'tenant-uuid'] },
      { method: 'is', args: ['hidden_at', null] },
    ]);
    expect(handlers.insert).toHaveBeenCalledWith({
      attachment_id: ATTACHMENT_ID,
      tenant_id: 'tenant-uuid',
      reporter_id: 'tech-1',
      reason: 'inappropriate',
      note: 'looks wrong',
    });
  });

  it('stores a blank note as null', async () => {
    stub({});
    await service.report(OWNER, JOB_ID, ATTACHMENT_ID, {
      reason: 'other',
      note: '   ',
    });
    expect(handlers.insert).toHaveBeenCalledWith(
      expect.objectContaining({ note: null }),
    );
  });

  it('maps an attachment read failure to 500', async () => {
    stub({ attachment: { data: null, error: { message: 'db down' } } });
    await expect(
      service.report(OWNER, JOB_ID, ATTACHMENT_ID, DTO),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('answers 404 when the photo is missing, hidden, or on another job', async () => {
    stub({ attachment: { data: null, error: null } });
    await expect(
      service.report(OWNER, JOB_ID, ATTACHMENT_ID, DTO),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maps a non-duplicate insert failure to 500', async () => {
    stub({ insert: { data: null, error: { code: '08006', message: 'lost' } } });
    await expect(
      service.report(OWNER, JOB_ID, ATTACHMENT_ID, DTO),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('returns the existing report with created=false on a duplicate report', async () => {
    stub({ insert: { data: null, error: { code: '23505' } } });
    const result = await service.report(OWNER, JOB_ID, ATTACHMENT_ID, DTO);
    expect(result).toEqual({
      report: {
        id: 'report-uuid',
        attachmentId: ATTACHMENT_ID,
        reason: 'inappropriate',
        status: 'open',
        createdAt: '2026-09-01T10:00:00Z',
      },
      created: false,
    });
    expect(calls.existing).toEqual([
      { method: 'eq', args: ['attachment_id', ATTACHMENT_ID] },
      { method: 'eq', args: ['reporter_id', 'owner-uuid'] },
    ]);
  });

  it('fails with 500 when a duplicate is reported but the existing row cannot be read', async () => {
    stub({
      insert: { data: null, error: { code: '23505' } },
      existing: { data: null, error: { message: 'read failed' } },
    });
    await expect(
      service.report(OWNER, JOB_ID, ATTACHMENT_ID, DTO),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('fails with 500 when a duplicate is reported but the existing row is missing', async () => {
    stub({
      insert: { data: null, error: { code: '23505' } },
      existing: { data: null, error: null },
    });
    await expect(
      service.report(OWNER, JOB_ID, ATTACHMENT_ID, DTO),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});
