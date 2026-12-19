import { UnprocessableEntityException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { PayrollSettingsService } from './payroll-settings.service';

/**
 * Story 28-3 — the payroll settings: one divisor per company with no history,
 * and the first salary month that never moves. An absent row reads as the
 * defaults; saving the current divisor writes and audits nothing.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function build(
  opts: {
    row?: {
      divisor_convention: string;
      first_salary_month: string | null;
      updated_at: string;
    } | null;
    readError?: { message: string };
    currentDivisor?: string;
    /** What the row already stored (the coalesce result). */
    storedFirstMonth?: string;
    /** Make the pg transaction itself reject (connection/DB failure). */
    txReject?: boolean;
  } = {},
) {
  const audits: Array<Record<string, unknown>> = [];
  const updates: unknown[][] = [];
  const admin = {
    from: jest.fn(() => ({
      select: jest.fn(() => ({
        eq: jest.fn(() => ({
          maybeSingle: jest.fn(() =>
            Promise.resolve(
              opts.readError
                ? { data: null, error: opts.readError }
                : { data: opts.row ?? null, error: null },
            ),
          ),
        })),
      })),
    })),
    rpc: jest.fn((fn: string, args: Record<string, unknown>) => {
      if (fn === 'write_audit_row') audits.push(args);
      return Promise.resolve({ error: null });
    }),
  };
  const factory = {
    createAdmin: jest.fn(() => admin),
  } as unknown as jest.Mocked<SupabaseClientFactory>;

  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      if (sql.includes('returning first_salary_month'))
        return {
          rows: [
            {
              first_salary_month: opts.storedFirstMonth ?? params?.[1] ?? null,
            },
          ],
        };
      if (sql.includes('insert into public.payroll_settings'))
        return { rows: [], rowCount: 1 };
      if (sql.includes('select divisor_convention'))
        return {
          rows: [{ divisor_convention: opts.currentDivisor ?? 'fixed-26' }],
        };
      if (sql.includes('update public.payroll_settings')) {
        updates.push(params ?? []);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [] };
    }),
  };
  const pg = {
    withTransaction: (work: (client: unknown) => Promise<unknown>) =>
      opts.txReject
        ? Promise.reject(new Error('connection refused'))
        : work(tx),
  } as unknown as PgPoolFactory;
  const service = new PayrollSettingsService(factory, pg);
  return { service, admin, audits, updates, tx };
}

describe('PayrollSettingsService', () => {
  it('an absent row reads as fixed-26 and never run', async () => {
    const { service } = build({ row: null });
    await expect(service.read('tenant-1')).resolves.toEqual({
      divisorConvention: 'fixed-26',
      firstSalaryMonth: null,
      updatedAt: null,
    });
  });

  it('reads the stored settings', async () => {
    const { service } = build({
      row: {
        divisor_convention: 'fixed-30',
        first_salary_month: '2026-11',
        updated_at: '2026-12-03T10:00:00.000Z',
      },
    });
    await expect(service.get(user)).resolves.toEqual({
      divisorConvention: 'fixed-30',
      firstSalaryMonth: '2026-11',
      updatedAt: '2026-12-03T10:00:00.000Z',
    });
  });

  it('a read failure is a 500, never a silent default', async () => {
    const { service } = build({ readError: { message: 'down' } });
    await expect(service.read('tenant-1')).rejects.toMatchObject({
      status: 500,
    });
  });

  it('refuses a divisor that is not one of the three, in plain words', async () => {
    const { service } = build();
    const err = await service.saveDivisor(user, 'fixed-27').catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    expect((err as UnprocessableEntityException).getResponse()).toMatchObject({
      message: 'divisorConvention must be one of calendar, fixed-30, fixed-26',
    });
  });

  it('saving the current divisor changes nothing and audits nothing', async () => {
    const { service, audits, updates, tx } = build({
      row: {
        divisor_convention: 'fixed-26',
        first_salary_month: null,
        updated_at: '2026-12-03T10:00:00.000Z',
      },
      currentDivisor: 'fixed-26',
    });
    await service.saveDivisor(user, 'fixed-26');
    expect(updates).toHaveLength(0);
    expect(audits).toHaveLength(0);
    expect(
      tx.query.mock.calls.some(([sql]) => String(sql).includes('for update')),
    ).toBe(true);
  });

  it('a change writes one row and one audit with the old and new values', async () => {
    const { service, audits, updates } = build({
      row: {
        divisor_convention: 'fixed-30',
        first_salary_month: null,
        updated_at: '2026-12-03T10:00:00.000Z',
      },
      currentDivisor: 'fixed-26',
    });
    await service.saveDivisor(user, 'fixed-30');
    expect(updates).toHaveLength(1);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      p_action: 'payroll.divisor_saved',
      p_tenant_id: 'tenant-1',
      p_details: { old: 'fixed-26', new: 'fixed-30' },
    });
  });

  it('claimFirstSalaryMonth keeps the value already saved (it never moves)', async () => {
    const { service, tx } = build({ storedFirstMonth: '2026-09' });
    await expect(
      service.claimFirstSalaryMonth('tenant-1', '2026-11'),
    ).resolves.toBe('2026-09');
    // The never-moves rule is the SQL's coalesce, not the mock's answer.
    const sql = String(
      tx.query.mock.calls
        .map(([q]) => String(q))
        .find((q) => q.includes('returning first_salary_month')),
    );
    expect(sql).toContain('coalesce(');
    expect(sql).toContain('excluded.first_salary_month');
  });

  it('claimFirstSalaryMonth saves a month when none is stored', async () => {
    const { service } = build();
    await expect(
      service.claimFirstSalaryMonth('tenant-1', '2026-11'),
    ).resolves.toBe('2026-11');
  });

  it('a failed divisor transaction is a 500, not a silent success', async () => {
    const { service } = build({ txReject: true });
    await expect(service.saveDivisor(user, 'fixed-30')).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to save the payroll settings' },
    });
  });

  it('a failed first-salary-month transaction is a 500, never a false claim', async () => {
    const { service } = build({ txReject: true });
    await expect(
      service.claimFirstSalaryMonth('tenant-1', '2026-11'),
    ).rejects.toMatchObject({
      status: 500,
      response: { message: 'Failed to start the payroll run' },
    });
  });
});
