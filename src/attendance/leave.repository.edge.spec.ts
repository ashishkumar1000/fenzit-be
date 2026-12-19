import type { PoolClient } from 'pg';
import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import {
  findDaysForRequests,
  insertLeaveRequest,
  listLeaveRequests,
} from './leave.repository';

/**
 * Leave repository edge contracts (CAP-12, list visibility, day batching):
 * the insert maps a vanished leave type FK (23503) to the 404 contract and
 * rethrows anything else; the list hides forbidden (employee, filer) pairs
 * via one unnest NOT EXISTS filter; and findDaysForRequests batches and
 * groups day rows without a query for an empty page.
 */

type QueryResult = { rows: unknown[]; rowCount?: number };

function fakeTx(handler: (sql: string, params: unknown[]) => QueryResult) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    return handler(sql, params);
  });
  return { tx: { query } as unknown as PoolClient, calls };
}

const insertInput = {
  tenantId: 't1',
  employeeId: 'e1',
  requestId: 'r1',
  startDate: '2026-11-20',
  endDate: '2026-11-21',
  part: 'full_day',
  reason: 'Family function',
  createdBy: 'u1',
  leaveTypeId: 'lt1',
};

describe('leave.repository edge contracts', () => {
  it('insertLeaveRequest returns the inserted request row', async () => {
    const row = { id: 'lr1', tenant_id: 't1', employee_id: 'e1' };
    const { tx, calls } = fakeTx(() => ({ rows: [row] }));
    await expect(insertLeaveRequest(tx, insertInput)).resolves.toBe(row);
    expect(calls[0].params).toEqual([
      't1',
      'e1',
      'r1',
      '2026-11-20',
      '2026-11-21',
      'full_day',
      'Family function',
      'u1',
      'lt1',
    ]);
  });

  it('a vanished leave type FK (23503) maps to the 404 RESOURCE_NOT_FOUND contract', async () => {
    const { tx } = fakeTx(() => {
      const err = new Error('fk violation') as Error & { code?: string };
      err.code = '23503';
      throw err;
    });
    const err = await insertLeaveRequest(tx, insertInput).catch(
      (e: unknown) => e as HttpException,
    );
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(HttpStatus.NOT_FOUND);
    expect((err.getResponse() as { error_code: string }).error_code).toBe(
      ErrorCode.RESOURCE_NOT_FOUND,
    );
    expect((err.getResponse() as { message: string }).message).toBe(
      'The leave type is not in this company',
    );
  });

  it('an unrelated insert error propagates untouched', async () => {
    const { tx } = fakeTx(() => {
      const err = new Error('numeric overflow') as Error & { code?: string };
      err.code = '22003';
      throw err;
    });
    await expect(insertLeaveRequest(tx, insertInput)).rejects.toMatchObject({
      code: '22003',
    });
  });

  it('listLeaveRequests hides forbidden (employee, filer) pairs with one NOT EXISTS filter', async () => {
    const { tx, calls } = fakeTx(() => ({ rows: [] }));
    await listLeaveRequests(tx, {
      tenantId: 't1',
      hiddenPairs: { employeeIds: ['e1'], createdBy: ['c1'] },
      limit: 10,
    });
    expect(calls[0].sql).toContain(
      'not exists (select 1 from unnest($2::uuid[], $3::uuid[]) h(e, c)',
    );
    expect(calls[0].params).toEqual(['t1', ['e1'], ['c1'], 11, null]);
  });

  it('findDaysForRequests returns an empty map without querying for an empty page', async () => {
    const { tx, calls } = fakeTx(() => ({ rows: [] }));
    await expect(findDaysForRequests(tx, [])).resolves.toEqual(new Map());
    expect(calls).toHaveLength(0);
  });

  it('findDaysForRequests batches ids and groups day rows per request', async () => {
    const { tx, calls } = fakeTx(() => ({
      rows: [
        {
          leave_request_id: 'lr1',
          leave_date: '2026-11-20',
          state: 'approved',
        },
        {
          leave_request_id: 'lr1',
          leave_date: '2026-11-21',
          state: 'approved',
        },
        { leave_request_id: 'lr2', leave_date: '2026-11-22', state: 'pending' },
      ],
    }));
    const result = await findDaysForRequests(tx, ['lr1', 'lr2']);
    expect(calls[0].params).toEqual([['lr1', 'lr2']]);
    expect(result.get('lr1')).toEqual([
      { leave_date: '2026-11-20', state: 'approved' },
      { leave_date: '2026-11-21', state: 'approved' },
    ]);
    expect(result.get('lr2')).toEqual([
      { leave_date: '2026-11-22', state: 'pending' },
    ]);
    expect(result.size).toBe(2);
  });
});
