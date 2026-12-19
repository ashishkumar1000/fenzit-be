import type { PoolClient } from 'pg';
import { HttpException } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { decodeCursor, encodeCursor } from '../common/utils/cursor.util';
import { LeaveReadService } from './leave-read.service';
import type { LeaveListRow } from './leave.repository';

/**
 * Leave list keyset cursor contract (17-1/D13): a valid cursor is decoded
 * and forwarded to listLeaveRequests as cursorCreatedAt/cursorId; a full
 * page mints a nextCursor tagged with the route's own scope; a cursor
 * minted for the other leave list is rejected 400 before any repository
 * read.
 */

const mockListLeaveRequests = jest.fn();
const mockFindDaysForRequests = jest.fn();
const mockReadPageSpanFacts = jest.fn();
const mockFindOfficeNames = jest.fn();

jest.mock('./leave.repository', () => ({
  ...jest.requireActual('./leave.repository'),
  listLeaveRequests: (...args: unknown[]) => mockListLeaveRequests(...args),
  findDaysForRequests: (...args: unknown[]) => mockFindDaysForRequests(...args),
  readPageSpanFacts: (...args: unknown[]) => mockReadPageSpanFacts(...args),
  findOfficeNames: (...args: unknown[]) => mockFindOfficeNames(...args),
}));

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const OWNER = '55555555-5555-4555-8555-555555555555';
const ROW_A = '33333333-3333-4333-8333-333333333334';
const ROW_B = '33333333-3333-4333-8333-333333333335';
const PREV = '33333333-3333-4333-8333-333333333333';
const PREV_AT = '2026-11-23T10:00:00.000Z';

const owner: RequestUser = {
  userId: OWNER,
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};
const tech: RequestUser = {
  userId: EMP,
  tenantId: TENANT,
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function listRow(id: string, createdAt: string): LeaveListRow {
  return {
    id,
    tenant_id: TENANT,
    employee_id: EMP,
    request_id: '44444444-4444-4444-8444-444444444444',
    start_date: '2026-10-02',
    end_date: '2026-10-02',
    part: 'full_day',
    reason: 'Trip',
    created_by: EMP,
    created_at: createdAt,
    employee_name: 'Ravi Kumar',
    employee_code: 'EMP-007',
    derived_status: 'rejected',
    leave_type_id: null,
    leave_type_code: null,
    leave_type_name: null,
  };
}

function txOver() {
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('from public.memberships m'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    if (sql.includes('attendance_today'))
      return Promise.resolve({
        rows: [{ today: '2026-11-24' }],
        rowCount: 1,
      });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { tx: { query } as unknown as PoolClient, queries };
}

function serviceOver(tx: PoolClient): LeaveReadService {
  const pool = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work(tx),
  };
  return new LeaveReadService(
    pool as unknown as PgPoolFactory,
    {
      presignReadUrl: (key: string) =>
        Promise.resolve(`https://signed.example/${key}`),
    } as never,
  );
}

async function expectError(
  promise: Promise<unknown>,
  status: number,
  code: string,
  message?: string,
) {
  const err = await promise.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(HttpException);
  const ex = err as HttpException;
  expect(ex.getStatus()).toBe(status);
  const body = ex.getResponse() as { error_code: string; message: string };
  expect(body.error_code).toBe(code);
  if (message !== undefined) expect(body.message).toContain(message);
}

beforeEach(() => {
  mockListLeaveRequests.mockReset().mockResolvedValue([]);
  mockFindDaysForRequests.mockReset().mockResolvedValue(new Map());
  mockReadPageSpanFacts
    .mockReset()
    .mockResolvedValue(new Map([[EMP, new Map()]]));
  mockFindOfficeNames.mockReset().mockResolvedValue(new Map());
});

describe('LeaveReadService list cursors', () => {
  it('listForOwner forwards the keyset pair and mints an owner-scope next cursor', async () => {
    const cursor = encodeCursor(PREV, PREV_AT, 'leave-owner-list');
    mockListLeaveRequests.mockResolvedValue([
      listRow(ROW_A, '2026-11-22T10:00:00.000Z'),
      listRow(ROW_B, '2026-11-21T10:00:00.000Z'),
    ]);
    const result = await serviceOver(txOver().tx).listForOwner(owner, {
      cursor,
      limit: 1,
    });

    expect(mockListLeaveRequests).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: TENANT,
        cursorCreatedAt: PREV_AT,
        cursorId: PREV,
        limit: 1,
      }),
    );
    expect(result.hasMore).toBe(true);
    expect(result.data).toHaveLength(1);
    const next = decodeCursor(result.nextCursor as string, 'leave-owner-list');
    expect(next.id).toBe(ROW_A);
    expect(next.createdAt).toBe('2026-11-22T10:00:00.000Z');
    expect(next.scope).toBe('leave-owner-list');
  });

  it('listMine forwards the keyset pair and mints a me-scope next cursor', async () => {
    const cursor = encodeCursor(PREV, PREV_AT, 'leave-me-list');
    mockListLeaveRequests.mockResolvedValue([
      listRow(ROW_A, '2026-11-22T10:00:00.000Z'),
      listRow(ROW_B, '2026-11-21T10:00:00.000Z'),
    ]);
    const result = await serviceOver(txOver().tx).listMine(tech, {
      cursor,
      limit: 1,
    });

    expect(mockListLeaveRequests).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantId: TENANT,
        employeeId: EMP,
        cursorCreatedAt: PREV_AT,
        cursorId: PREV,
        limit: 1,
      }),
    );
    expect(result.hasMore).toBe(true);
    const next = decodeCursor(result.nextCursor as string, 'leave-me-list');
    expect(next.id).toBe(ROW_A);
    expect(next.scope).toBe('leave-me-list');
    expect(mockFindOfficeNames).not.toHaveBeenCalled();
  });

  it('rejects a foreign-scope cursor 400 before any list read on both routes', async () => {
    const ownerCursor = encodeCursor(PREV, PREV_AT, 'leave-owner-list');
    await expectError(
      serviceOver(txOver().tx).listMine(tech, { cursor: ownerCursor }),
      400,
      ErrorCode.VALIDATION_ERROR,
      'Invalid cursor',
    );
    const meCursor = encodeCursor(PREV, PREV_AT, 'leave-me-list');
    await expectError(
      serviceOver(txOver().tx).listForOwner(owner, { cursor: meCursor }),
      400,
      ErrorCode.VALIDATION_ERROR,
      'Invalid cursor',
    );
    expect(mockListLeaveRequests).not.toHaveBeenCalled();
  });
});
