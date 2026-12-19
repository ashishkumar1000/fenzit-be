import type { PoolClient } from 'pg';
import { HttpException } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { MonthlyService } from './monthly';

/**
 * 19-3 monthly range guards (D6): malformed dates, inverted range, the
 * inclusive 31-day cap, to <= tenant-today, and tenant presence on both
 * routes — all validated before any per-employee read.
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const TODAY = '2026-11-24';
const owner: RequestUser = {
  userId: '55555555-5555-4555-8555-555555555555',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};
const tech: RequestUser = {
  userId: '22222222-2222-4222-8222-2222222222a1',
  tenantId: TENANT,
  role: Role.TECHNICIAN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function serviceOver() {
  const queries: { sql: string; params: unknown[] }[] = [];
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('attendance_today'))
      return Promise.resolve({ rows: [{ today: TODAY }], rowCount: 1 });
    if (sql.includes('select distinct on (e.employee_id)'))
      return Promise.resolve({ rows: [], rowCount: 0 });
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const tx = { query } as unknown as PoolClient;
  const pg = {
    withTransaction: async <T>(work: (client: PoolClient) => Promise<T>) =>
      work(tx),
  } as unknown as PgPoolFactory;
  return {
    service: new MonthlyService(
      pg,
      {} as unknown as SupabaseClientFactory,
      {} as never,
    ),
    queries,
  };
}

async function expectError(
  run: () => Promise<unknown>,
  status: number,
  message: string,
) {
  const err = await Promise.resolve()
    .then(run)
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(HttpException);
  const ex = err as HttpException;
  expect(ex.getStatus()).toBe(status);
  const body = ex.getResponse() as { error_code: string; message: string };
  expect(body.error_code).toBe(ErrorCode.ATTENDANCE_INVALID_RANGE);
  expect(body.message).toContain(message);
}

describe('MonthlyService range guards', () => {
  it('422s malformed dates, inverted range and >31-day spans before a transaction', async () => {
    const { service } = serviceOver();
    await expectError(
      () => service.forOwner(owner, '2026/11/01', '2026-11-24'),
      422,
      'YYYY-MM-DD',
    );
    await expectError(
      () => service.forOwner(owner, '2026-11-01', '24-11-2026'),
      422,
      'YYYY-MM-DD',
    );
    await expectError(
      () => service.forOwner(owner, '2026-11-24', '2026-11-01'),
      422,
      'before the start date',
    );
    await expectError(
      () => service.forOwner(owner, '2026-10-24', '2026-11-24'),
      422,
      'at most 31 days',
    );
    // Exactly 31 days (2026-10-25..2026-11-24) is admitted.
    await expect(
      service.forOwner(owner, '2026-10-25', '2026-11-24'),
    ).resolves.toMatchObject({ from: '2026-10-25', to: '2026-11-24' });
  });

  it('422s an end date after tenant-today and reads no employees', async () => {
    const { service, queries } = serviceOver();
    await expectError(
      () => service.forOwner(owner, '2026-11-20', '2026-11-25'),
      422,
      'after today',
    );
    expect(queries.some((q) => q.sql.includes('distinct on'))).toBe(false);
  });

  it('applies the same range guard to the me route', async () => {
    const { service } = serviceOver();
    await expectError(
      () => service.forMe(tech, '2026-11-24', '2026-11-01'),
      422,
      'before the start date',
    );
    await expectError(
      () => service.forMe(tech, '2026-01-01', '2026-03-15'),
      422,
      'at most 31 days',
    );
  });

  it('requires a tenant on both routes', async () => {
    const { service } = serviceOver();
    for (const run of [
      () =>
        service.forOwner(
          { ...owner, tenantId: null },
          '2026-11-20',
          '2026-11-24',
        ),
      () =>
        service.forMe({ ...tech, tenantId: null }, '2026-11-20', '2026-11-24'),
    ]) {
      const err = await Promise.resolve()
        .then(run)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(400);
      expect(
        ((err as HttpException).getResponse() as { error_code: string })
          .error_code,
      ).toBe(ErrorCode.VALIDATION_ERROR);
    }
  });
});
