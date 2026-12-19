import type { PoolClient } from 'pg';
import {
  ackAttempts,
  findActiveOverride,
  findActiveOverrideDates,
  findCorrectionHistory,
  findOriginalRecordForDate,
  insertCorrection,
  softDeleteOverride,
  upsertOverride,
} from './corrections.repository';

/**
 * SQL contracts for the corrections repository (18-2): every statement is
 * parameterised and tenant/employee scoped, the upsert un-deletes the same
 * physical row and clears the opposite arm, rowCount defaults to zero, and
 * the history query composes its keyset filters without interpolating
 * values into SQL.
 */

type QueryResult = { rows: unknown[]; rowCount?: number | null };

function fakeTx(handler: (sql: string, params: unknown[]) => QueryResult) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    return handler(sql, params);
  });
  return { tx: { query } as unknown as PoolClient, calls };
}

describe('corrections repository SQL contracts', () => {
  it('findActiveOverride returns the active row or null', async () => {
    const row = {
      id: 'ov-1',
      status: 'present',
      manual_checkin_at: null,
      manual_checkout_at: null,
      deleted_at: null,
      created_by: 'u1',
    };
    const hit = fakeTx(() => ({ rows: [row] }));
    await expect(
      findActiveOverride(hit.tx, 't1', 'e1', '2026-11-20'),
    ).resolves.toEqual(row);
    expect(hit.calls[0].params).toEqual(['t1', 'e1', '2026-11-20']);
    expect(hit.calls[0].sql).toContain('deleted_at is null');

    const miss = fakeTx(() => ({ rows: [] }));
    await expect(
      findActiveOverride(miss.tx, 't1', 'e1', '2026-11-20'),
    ).resolves.toBeNull();
  });

  it('upsertOverride writes one arm and un-deletes on conflict', async () => {
    const { tx, calls } = fakeTx(() => ({ rows: [] }));
    await upsertOverride(tx, {
      tenantId: 't1',
      employeeId: 'e1',
      workDate: '2026-11-20',
      status: null,
      manualCheckinAt: '2026-11-20T04:00:00Z',
      manualCheckoutAt: null,
      createdBy: 'actor',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain(
      'on conflict (employee_id, work_date) do update set',
    );
    expect(calls[0].sql).toContain('deleted_at = null');
    expect(calls[0].sql).toContain('created_by = excluded.created_by');
    expect(calls[0].params).toEqual([
      't1',
      'e1',
      '2026-11-20',
      null,
      '2026-11-20T04:00:00Z',
      null,
      'actor',
    ]);
  });

  it('findOriginalRecordForDate returns the original row or null', async () => {
    const hit = fakeTx(() => ({
      rows: [{ checkin_at: '2026-11-20T04:00:00Z' }],
    }));
    await expect(
      findOriginalRecordForDate(hit.tx, 't1', 'e1', '2026-11-20'),
    ).resolves.toEqual({ checkin_at: '2026-11-20T04:00:00Z' });
    expect(hit.calls[0].params).toEqual(['t1', 'e1', '2026-11-20']);
    expect(hit.calls[0].sql).toContain('from public.attendance_records');

    const miss = fakeTx(() => ({ rows: [] }));
    await expect(
      findOriginalRecordForDate(miss.tx, 't1', 'e1', '2026-11-20'),
    ).resolves.toBeNull();
  });

  it('insertCorrection serialises both values as JSON and returns the audit row', async () => {
    const created = { id: 'c1', created_at: '2026-11-24T09:00:00Z' };
    const { tx, calls } = fakeTx(() => ({ rows: [created] }));
    await expect(
      insertCorrection(tx, {
        tenantId: 't1',
        employeeId: 'e1',
        workDate: '2026-11-20',
        actorId: 'a1',
        oldValue: { status: null, checkinAt: null, checkoutAt: null },
        newValue: { status: 'present', checkinAt: null, checkoutAt: null },
        note: 'Fix',
      }),
    ).resolves.toEqual(created);
    expect(calls[0].params).toEqual([
      't1',
      'e1',
      '2026-11-20',
      'a1',
      'Fix',
      JSON.stringify({ status: null, checkinAt: null, checkoutAt: null }),
      JSON.stringify({ status: 'present', checkinAt: null, checkoutAt: null }),
    ]);
    expect(calls[0].sql).toContain('into public.attendance_corrections');
  });

  it('softDeleteOverride and ackAttempts default a missing rowCount to zero', async () => {
    const deleted = fakeTx(() => ({ rows: [], rowCount: 2 }));
    await expect(
      softDeleteOverride(deleted.tx, 't1', 'e1', '2026-11-20'),
    ).resolves.toBe(2);
    expect(deleted.calls[0].sql).toContain('set deleted_at = now()');
    expect(deleted.calls[0].params).toEqual(['t1', 'e1', '2026-11-20']);

    const missing = fakeTx(() => ({ rows: [], rowCount: null }));
    await expect(
      softDeleteOverride(missing.tx, 't1', 'e1', '2026-11-20'),
    ).resolves.toBe(0);

    const acked = fakeTx(() => ({ rows: [], rowCount: 4 }));
    await expect(
      ackAttempts(acked.tx, {
        tenantId: 't1',
        employeeId: 'e1',
        workDate: '2026-11-20',
        timezone: 'Asia/Kolkata',
      }),
    ).resolves.toBe(4);
    expect(acked.calls[0].sql).toContain("outcome = 'mocked'");
    expect(acked.calls[0].sql).toContain(
      '(attempted_at at time zone $3::text)::date = $4::date',
    );
    expect(acked.calls[0].params).toEqual([
      't1',
      'e1',
      'Asia/Kolkata',
      '2026-11-20',
    ]);

    const noCount = fakeTx(() => ({ rows: [] }));
    await expect(
      ackAttempts(noCount.tx, {
        tenantId: 't1',
        employeeId: 'e1',
        workDate: '2026-11-20',
        timezone: 'Asia/Kolkata',
      }),
    ).resolves.toBe(0);
  });

  it('findCorrectionHistory scopes by tenant and adds optional filters + keyset', async () => {
    const rows = [{ id: 'c1' }];
    const base = fakeTx(() => ({ rows }));
    await expect(
      findCorrectionHistory(base.tx, { tenantId: 't1', limit: 10 }),
    ).resolves.toEqual(rows);
    expect(base.calls[0].params).toEqual(['t1', 11]);
    expect(base.calls[0].sql).not.toContain('employee_id =');
    expect(base.calls[0].sql).not.toContain('work_date =');
    expect(base.calls[0].sql).toContain(
      'order by c.created_at desc, c.id desc',
    );

    const filtered = fakeTx(() => ({ rows: [] }));
    await findCorrectionHistory(filtered.tx, {
      tenantId: 't1',
      employeeId: 'e1',
      workDate: '2026-11-20',
      cursorCreatedAt: '2026-11-24T09:00:00Z',
      cursorId: 'c1',
      limit: 20,
    });
    expect(filtered.calls[0].params).toEqual([
      't1',
      'e1',
      '2026-11-20',
      '2026-11-24T09:00:00Z',
      'c1',
      21,
    ]);
    expect(filtered.calls[0].sql).toContain('c.employee_id = $2::uuid');
    expect(filtered.calls[0].sql).toContain('c.work_date = $3::date');
    expect(filtered.calls[0].sql).toContain(
      '(c.created_at, c.id) < ($4::timestamptz, $5::uuid)',
    );

    // A lone cursor timestamp is not a complete keyset pair.
    const partial = fakeTx(() => ({ rows: [] }));
    await findCorrectionHistory(partial.tx, {
      tenantId: 't1',
      cursorCreatedAt: '2026-11-24T09:00:00Z',
      limit: 5,
    });
    expect(partial.calls[0].sql).not.toContain('(c.created_at, c.id) <');
    expect(partial.calls[0].params).toEqual(['t1', 6]);
  });

  it('findActiveOverrideDates returns ordered dates for non-absent overrides', async () => {
    const { tx, calls } = fakeTx(() => ({
      rows: [{ work_date: '2026-11-20' }, { work_date: '2026-11-22' }],
    }));
    await expect(
      findActiveOverrideDates(tx, {
        tenantId: 't1',
        employeeId: 'e1',
        start: '2026-11-18',
        end: '2026-11-24',
      }),
    ).resolves.toEqual(['2026-11-20', '2026-11-22']);
    expect(calls[0].params).toEqual(['t1', 'e1', '2026-11-18', '2026-11-24']);
    expect(calls[0].sql).toContain("status in ('present', 'half_day')");
    expect(calls[0].sql).toContain('order by work_date asc');
    expect(calls[0].sql).toContain('deleted_at is null');
  });
});
