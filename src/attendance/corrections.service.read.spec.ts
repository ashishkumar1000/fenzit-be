import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { decodeCursor, encodeCursor } from '../common/utils/cursor.util';
import {
  CORRECTIONS_EMPLOYEE as EMP,
  CORRECTIONS_TENANT as TENANT,
  correctionsOwner as owner,
  expectError,
  mockFindHistory as mockFindCorrectionHistory,
  resetCorrectionsMocks,
  serviceOver,
  supabaseOver,
  txOver,
} from './corrections-service-test-builder';

/**
 * CorrectionsService read contracts (D6): owner 404-no-leak vs me AD-17
 * access gate, tenant timezone resolution, cursor scope + keyset paging,
 * limit clamping, and the tenant-offset mapping of history rows.
 */

const ROW_ID = '77777777-7777-4777-8777-777777777777';
const CURSOR_AT = '2026-11-24T09:00:00.000Z';

const tech: RequestUser = {
  userId: EMP,
  tenantId: TENANT,
  role: Role.TECHNICIAN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function historyRow(over: Record<string, unknown> = {}) {
  return {
    id: ROW_ID,
    employee_id: EMP,
    work_date: '2026-11-20',
    created_at: '2026-11-24T09:00:00.000Z',
    note: 'Fix the day',
    old_value: { status: null, checkinAt: null, checkoutAt: null },
    new_value: {
      status: 'present',
      checkinAt: null,
      checkoutAt: null,
    },
    actor_name: 'Owner',
    ...over,
  };
}

beforeEach(() => {
  resetCorrectionsMocks();
});

describe('CorrectionsService.listOwner', () => {
  it('422s a malformed employeeId before opening the transaction', async () => {
    const { tx } = txOver();
    await expectError(
      serviceOver(tx).listOwner(owner, 'nope', { workDate: '2026-11-20' }),
      422,
      ErrorCode.VALIDATION_ERROR,
      'employeeId must be a UUID',
    );
    expect(mockFindCorrectionHistory).not.toHaveBeenCalled();
  });

  it('404s a foreign employee (no existence leak) and never reads history', async () => {
    await expectError(
      serviceOver(txOver({ exists: '0' }).tx).listOwner(owner, EMP, {}),
      404,
      ErrorCode.ATTENDANCE_EMPLOYEE_NOT_FOUND,
    );
    expect(mockFindCorrectionHistory).not.toHaveBeenCalled();
  });

  it('500s when the tenant timezone is missing', async () => {
    await expectError(
      serviceOver(txOver({ timezone: null }).tx).listOwner(owner, EMP, {}),
      500,
      ErrorCode.INTERNAL_SERVER_ERROR,
      'tenant timezone',
    );
    expect(mockFindCorrectionHistory).not.toHaveBeenCalled();
  });

  it('maps entries with tenant-offset correctedAt and forwards workDate + paging', async () => {
    mockFindCorrectionHistory.mockResolvedValue([historyRow()]);
    const { tx } = txOver();
    const result = await serviceOver(tx).listOwner(owner, EMP, {
      workDate: '2026-11-20',
    });
    expect(result).toEqual({
      data: [
        {
          id: ROW_ID,
          employeeId: EMP,
          workDate: '2026-11-20',
          correctedAt: '2026-11-24T14:30:00+05:30',
          actorName: 'Owner',
          note: 'Fix the day',
          oldValue: { status: null, checkinAt: null, checkoutAt: null },
          newValue: { status: 'present', checkinAt: null, checkoutAt: null },
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    expect(mockFindCorrectionHistory).toHaveBeenCalledWith(tx, {
      tenantId: TENANT,
      employeeId: EMP,
      workDate: '2026-11-20',
      cursorCreatedAt: undefined,
      cursorId: undefined,
      limit: 20,
    });
  });

  it('clamps limit into [1, 50] and returns a keyset next cursor on a full page', async () => {
    mockFindCorrectionHistory.mockResolvedValue([
      historyRow({ id: '77777777-7777-4777-8777-777777777771' }),
      historyRow({ id: '77777777-7777-4777-8777-777777777772' }),
      historyRow({ id: '77777777-7777-4777-8777-777777777773' }),
    ]);
    const { tx } = txOver();
    const result = await serviceOver(tx).listOwner(owner, EMP, { limit: 2 });
    expect(result.hasMore).toBe(true);
    expect(result.data.map((d) => d.id)).toEqual([
      '77777777-7777-4777-8777-777777777771',
      '77777777-7777-4777-8777-777777777772',
    ]);
    const decoded = decodeCursor(
      result.nextCursor as string,
      'day-corrections-owner',
    );
    expect(decoded.id).toBe('77777777-7777-4777-8777-777777777772');
    expect(decoded.createdAt).toBe(CURSOR_AT);
    expect(mockFindCorrectionHistory).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ limit: 2 }),
    );

    mockFindCorrectionHistory.mockResolvedValue([]);
    await serviceOver(tx).listOwner(owner, EMP, { limit: 0 });
    expect(mockFindCorrectionHistory).toHaveBeenLastCalledWith(
      tx,
      expect.objectContaining({ limit: 1 }),
    );
    await serviceOver(tx).listOwner(owner, EMP, { limit: 500 });
    expect(mockFindCorrectionHistory).toHaveBeenLastCalledWith(
      tx,
      expect.objectContaining({ limit: 50 }),
    );
  });

  it('forwards a valid cursor and rejects a cursor from another scope with 400', async () => {
    const { tx } = txOver();
    const cursor = encodeCursor(ROW_ID, CURSOR_AT, 'day-corrections-owner');
    await serviceOver(tx).listOwner(owner, EMP, { cursor });
    expect(mockFindCorrectionHistory).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        cursorCreatedAt: CURSOR_AT,
        cursorId: ROW_ID,
      }),
    );

    const foreign = encodeCursor(ROW_ID, CURSOR_AT, 'leave-me-list');
    await expectError(
      serviceOver(tx).listOwner(owner, EMP, { cursor: foreign }),
      400,
      ErrorCode.VALIDATION_ERROR,
      'Invalid cursor',
    );
  });
});

describe('CorrectionsService.listMine', () => {
  it('runs the AD-17 access gate and 403s when attendance is not active', async () => {
    const supabase = supabaseOver({
      data: { user_id: EMP, access_state: 'none' },
      error: null,
    });
    await expectError(
      serviceOver(txOver().tx, supabase.factory).listMine(tech, {}),
      403,
      ErrorCode.ATTENDANCE_NOT_TRACKED,
    );
    expect(mockFindCorrectionHistory).not.toHaveBeenCalled();
  });

  it('reads own entries only (identity from the JWT) and honours the me scope', async () => {
    const supabase = supabaseOver({
      data: { user_id: EMP, access_state: 'history_only' },
      error: null,
    });
    mockFindCorrectionHistory.mockResolvedValue([
      historyRow({ id: '77777777-7777-4777-8777-777777777772' }),
      historyRow({ id: '77777777-7777-4777-8777-777777777773' }),
    ]);
    const { tx, queries } = txOver();
    const result = await serviceOver(tx, supabase.factory).listMine(tech, {
      limit: 1,
    });
    expect(result.hasMore).toBe(true);
    expect(
      decodeCursor(result.nextCursor as string, 'day-corrections-me').id,
    ).toBe('77777777-7777-4777-8777-777777777772');
    expect(mockFindCorrectionHistory).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ employeeId: EMP, tenantId: TENANT }),
    );
    // No employee existence probe in the me scope — only the timezone read.
    expect(queries.some((q) => q.sql.includes('count(*)::text as n'))).toBe(
      false,
    );
  });
});
