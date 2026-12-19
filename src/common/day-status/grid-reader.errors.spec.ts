import { InternalServerErrorException, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ErrorCode } from '../enums/error-code.enum';
import { readDayStatusGrid } from './grid-reader';

interface QueryCall {
  sql: string;
  params: unknown[];
}

function txWithToday(today: string | undefined) {
  const calls: QueryCall[] = [];
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('attendance_today')) {
      return { rows: today === undefined ? [] : [{ today }] };
    }
    return { rows: [] };
  });
  return { tx: { query } as unknown as PoolClient, query, calls };
}

afterEach(() => jest.restoreAllMocks());

describe('readDayStatusGrid — setup error paths', () => {
  it.each([[undefined], ['2026-9-1'], ['not-a-date']])(
    'refuses a missing or non-ISO tenant date (%j) with a shaped 500',
    async (today) => {
      const { tx, calls } = txWithToday(today as string | undefined);

      const error = await readDayStatusGrid(
        tx,
        'tenant-1',
        ['u-1'],
        '2026-09-01',
        '2026-09-30',
      ).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getResponse()).toEqual({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to resolve tenant date',
      });
      // The tenant date read is tenant-bound and short-circuits before facts.
      expect(calls).toEqual([
        {
          sql: 'select public.attendance_today($1)::text as today',
          params: ['tenant-1'],
        },
      ]);
    },
  );

  it('refuses to build a grid when the tenant timezone is missing, logging the tenant', async () => {
    const { tx, calls } = txWithToday('2026-09-30');
    const errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    const error = await readDayStatusGrid(
      tx,
      'tenant-1',
      ['u-1'],
      '2026-09-01',
      '2026-09-30',
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to resolve day-status facts',
    });
    expect(errorSpy).toHaveBeenCalledWith('Tenant timezone missing', {
      tenantId: 'tenant-1',
    });
    expect(calls[0]).toEqual({
      sql: 'select public.attendance_today($1)::text as today',
      params: ['tenant-1'],
    });
    const factReads = calls.slice(1);
    expect(factReads.length).toBeGreaterThan(0);
    for (const call of factReads) {
      expect(call.params[0]).toBe('tenant-1');
      expect(
        call.sql.includes('tenant_id = $1::uuid') ||
          call.sql.includes('tenants where id = $1::uuid'),
      ).toBe(true);
    }
    const rangeReads = factReads.filter((call) =>
      call.sql.includes('daterange'),
    );
    expect(rangeReads.length).toBeGreaterThan(0);
    for (const call of rangeReads) {
      expect(call.params).toContain('[2026-09-01,2026-09-30]');
    }
    const holidayCall = factReads.find((call) =>
      call.sql.includes('from public.holidays h'),
    );
    expect(holidayCall?.params).toEqual([
      'tenant-1',
      '2026-09-01',
      '2026-09-30',
    ]);
  });
});
