import type { PoolClient } from 'pg';
import { HttpException, HttpStatus } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { LeaveBalanceService } from './leave-balance.service';

/**
 * GET /attendance/me/leave/balances (23-13): readOwnBalances requires a
 * tenant (400) and runs readBalancesFor scoped to the caller's tenant and
 * JWT userId — never a client-supplied employee id.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const EMP = '22222222-2222-4222-8222-222222222222';
const EARNED_ID = '33333333-3333-4333-8333-333333333331';

const tech: RequestUser = {
  userId: EMP,
  tenantId: TENANT,
  role: Role.TECHNICIAN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function catalogRow() {
  return {
    id: EARNED_ID,
    tenant_id: TENANT,
    code: 'earned',
    name: 'Earned Leave',
    accrual_mode: 'monthly',
    accrual_days: '1.00',
    carry_forward: true,
    allow_over_balance: false,
    paid: true,
    enabled: true,
  };
}

function serviceOver(queries: { sql: string; params: unknown[] }[]) {
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('attendance_today'))
      return Promise.resolve({ rows: [{ today: '2026-11-24' }] });
    if (sql.includes('accrual_mode is not null'))
      return Promise.resolve({ rows: [catalogRow()] });
    if (sql.includes('join_date::text as join_date'))
      return Promise.resolve({
        rows: [{ join_date: '2026-01-01', exit_date: null }],
      });
    if (sql.includes('d.employee_id = any($2::uuid[])'))
      return Promise.resolve({ rows: [] });
    if (sql.includes('from public.leave_balance_credits'))
      return Promise.resolve({ rows: [] });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const withTransaction = jest.fn(
    async <T>(work: (client: PoolClient) => Promise<T>) =>
      work({ query } as unknown as PoolClient),
  );
  const pg = { withTransaction } as unknown as PgPoolFactory;
  const service = new LeaveBalanceService(
    {} as unknown as SupabaseClientFactory,
    pg,
  );
  return { service, withTransaction, queries };
}

describe('LeaveBalanceService.readOwnBalances', () => {
  it('400s when the caller has no tenant and never opens a transaction', async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const { service, withTransaction } = serviceOver(queries);
    const err = await service
      .readOwnBalances({ ...tech, tenantId: null })
      .catch((e: unknown) => e as HttpException);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect((err.getResponse() as { error_code: string }).error_code).toBe(
      ErrorCode.VALIDATION_ERROR,
    );
    expect((err.getResponse() as { message: string }).message).toContain(
      'Company setup required',
    );
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('reads balances for the caller tenant and JWT userId', async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const { service, withTransaction } = serviceOver(queries);

    const result = await service.readOwnBalances(tech);

    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      typeId: EARNED_ID,
      code: 'earned',
      name: 'Earned Leave',
      accrualMode: 'monthly',
      accrualDays: 1,
      paid: true,
      enabled: true,
    });
    const bySql = (fragment: string) =>
      queries.find((q) => q.sql.includes(fragment))?.params;
    expect(bySql('attendance_today')).toEqual([TENANT]);
    expect(bySql('accrual_mode is not null')).toEqual([TENANT]);
    expect(bySql('join_date::text as join_date')).toEqual([TENANT, EMP]);
    expect(bySql('d.employee_id = any($2::uuid[])')).toEqual([
      TENANT,
      [EMP],
      expect.any(String),
      expect.any(String),
    ]);
    expect(bySql('from public.leave_balance_credits')).toEqual([TENANT, [EMP]]);
  });
});
