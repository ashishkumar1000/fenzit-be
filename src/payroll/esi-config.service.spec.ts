import { HttpException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { PayrollEsiConfigService } from './esi-config.service';
import { ESI_GOVT_DEFAULTS } from './esi-statutory';
import type { PutPayrollEsiConfigDto } from './dto/payroll-esi.dto';

/**
 * The ESI config API: whole-row dated saves, a no-op that compares every
 * field numerically, plain-English refusals before the DB constraints, and
 * defaults served with the list so the console never hard-codes them.
 */
function build(
  opts: {
    listRows?: Array<Record<string, unknown>>;
    listError?: { message: string } | null;
    existingRow?: Record<string, unknown> | null;
    existingError?: { message: string } | null;
    saveResult?: Record<string, unknown> | null;
    saveError?: { message: string } | null;
  } = {},
) {
  const upsertPayloads: Array<Record<string, unknown>> = [];
  const rpcCalls: Array<Record<string, unknown>> = [];
  const mkBuilder = () => {
    const b: Record<string, unknown> = {};
    let upsertPayload: Record<string, unknown> | undefined;
    let ordered = false;
    b['eq'] = jest.fn(() => b);
    b['select'] = jest.fn(() => b);
    b['maybeSingle'] = jest.fn(() => b);
    b['single'] = jest.fn(() => b);
    b['order'] = jest.fn(() => {
      ordered = true;
      return b;
    });
    b['upsert'] = jest.fn((payload: Record<string, unknown>) => {
      upsertPayload = payload;
      upsertPayloads.push(payload);
      return b;
    });
    b['then'] = (resolve: (v: unknown) => void) => {
      if (upsertPayload !== undefined) {
        resolve({
          data: opts.saveResult ?? null,
          error: opts.saveError ?? null,
        });
      } else if (ordered) {
        resolve({ data: opts.listRows ?? [], error: opts.listError ?? null });
      } else {
        resolve({
          data: opts.existingRow ?? null,
          error: opts.existingError ?? null,
        });
      }
    };
    return b;
  };
  const admin = {
    from: jest.fn(() => mkBuilder()),
    rpc: jest.fn((fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, ...args });
      return Promise.resolve({ data: null, error: null });
    }),
  };
  const factory = {
    createAdmin: jest.fn(() => admin),
  } as unknown as jest.Mocked<SupabaseClientFactory>;
  return {
    service: new PayrollEsiConfigService(factory),
    upsertPayloads,
    rpcCalls,
  };
}

async function httpError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    const http = e as HttpException;
    return {
      status: http.getStatus(),
      body: http.getResponse() as Record<string, unknown>,
    };
  }
  throw new Error('expected the call to be refused');
}

const admin: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const dto = (
  over: Partial<PutPayrollEsiConfigDto> = {},
): PutPayrollEsiConfigDto =>
  ({
    effectiveFrom: '2026-10-01',
    covered: true,
    ...ESI_GOVT_DEFAULTS,
    ...over,
  }) as PutPayrollEsiConfigDto;

const dbRow = (over: Record<string, unknown> = {}) => ({
  effective_from: '2026-10-01',
  covered: true,
  employee_rate: 0.75,
  employer_rate: 3.25,
  wage_ceiling: 21000,
  daily_wage_exemption: 176,
  wage_base: 'basic',
  rounding: 'up',
  updated_at: '2026-10-01T00:00:00Z',
  ...over,
});

describe('PayrollEsiConfigService.list', () => {
  it('returns the rows as fixed-decimal text plus the government defaults', async () => {
    const t = build({ listRows: [dbRow()] });
    const out = await t.service.list(admin);
    expect(out.defaults).toEqual(ESI_GOVT_DEFAULTS);
    expect(out.rows).toEqual([
      expect.objectContaining({
        effectiveFrom: '2026-10-01',
        employeeRate: '0.7500',
        wageCeiling: '21000.00',
      }),
    ]);
  });

  it('no rows (ESI never configured) still returns the defaults', async () => {
    const out = await build().service.list(admin);
    expect(out.rows).toEqual([]);
    expect(out.defaults).toEqual(ESI_GOVT_DEFAULTS);
  });

  it('a read failure is a 500 without DB text', async () => {
    const err = await httpError(
      build({ listError: { message: 'boom' } }).service.list(admin),
    );
    expect(err.status).toBe(500);
    expect(String(err.body['message'])).not.toContain('boom');
  });

  it('refuses a caller with no tenant', async () => {
    const err = await httpError(
      build().service.list({ ...admin, tenantId: undefined } as never),
    );
    expect(err.status).toBeGreaterThanOrEqual(400);
  });
});

describe('PayrollEsiConfigService.save', () => {
  it('writes the whole row for the tenant and audits it', async () => {
    const t = build({ saveResult: dbRow() });
    const view = await t.service.save(admin, dto());
    expect(view.effectiveFrom).toBe('2026-10-01');
    expect(t.upsertPayloads[0]).toMatchObject({
      tenant_id: 'tenant-A',
      effective_from: '2026-10-01',
      covered: true,
      employee_rate: '0.7500',
      employer_rate: '3.2500',
      wage_ceiling: '21000.00',
      daily_wage_exemption: '176.00',
      wage_base: 'basic',
      rounding: 'up',
    });
    expect(t.rpcCalls[0]['p_action']).toBe('payroll.esi_config_saved');
  });

  it('an identical re-save (DB numeric 0.75 vs text 0.7500) writes and audits nothing', async () => {
    const t = build({ existingRow: dbRow() });
    const view = await t.service.save(admin, dto());
    expect(view.updatedAt).toBe('2026-10-01T00:00:00Z');
    expect(t.upsertPayloads).toHaveLength(0);
    expect(t.rpcCalls).toHaveLength(0);
  });

  it.each([
    ['covered', { covered: false }],
    ['employeeRate', { employeeRate: '1.0000' }],
    ['employerRate', { employerRate: '4.0000' }],
    ['wageCeiling', { wageCeiling: '30000.00' }],
    ['dailyWageExemption', { dailyWageExemption: '0.00' }],
    ['wageBase', { wageBase: 'gross' }],
    ['rounding', { rounding: 'nearest' }],
  ] as const)(
    'a change to only %s is NOT a no-op: it writes and records the previous value',
    async (_field, change) => {
      const t = build({ existingRow: dbRow(), saveResult: dbRow() });
      await t.service.save(
        admin,
        dto(change as Partial<PutPayrollEsiConfigDto>),
      );
      expect(t.upsertPayloads).toHaveLength(1);
      expect(t.rpcCalls[0]['p_details']).toMatchObject({
        previous: { covered: true, wageBase: 'basic' },
      });
    },
  );

  it('refuses a zero ceiling in plain English, before any write', async () => {
    const t = build();
    const err = await httpError(
      t.service.save(admin, dto({ wageCeiling: '0.00' })),
    );
    expect(err.status).toBe(422);
    expect(String(err.body['message'])).toContain('wageCeiling');
    expect(t.upsertPayloads).toHaveLength(0);
  });

  it('refuses an absurdly large ceiling or exemption (422), accepts ₹1 crore', async () => {
    const t = build({ saveResult: dbRow() });
    for (const over of [
      { wageCeiling: '10000000.01' },
      { dailyWageExemption: '10000000.01' },
    ]) {
      expect((await httpError(t.service.save(admin, dto(over)))).status).toBe(
        422,
      );
    }
    expect(t.upsertPayloads).toHaveLength(0);
    await expect(
      t.service.save(admin, dto({ wageCeiling: '10000000.00' })),
    ).resolves.toBeDefined();
  });

  it('refuses a rate over 100%, accepts exactly 100%', async () => {
    const t = build({ saveResult: dbRow() });
    for (const over of [
      { employeeRate: '100.0001' },
      { employerRate: '100.0001' },
    ]) {
      const err = await httpError(t.service.save(admin, dto(over)));
      expect(err.status).toBe(422);
    }
    expect(t.upsertPayloads).toHaveLength(0);
    await expect(
      t.service.save(admin, dto({ employeeRate: '100.0000' })),
    ).resolves.toBeDefined();
  });

  it('a failed existence probe is a 500, never a silent no-op', async () => {
    const t = build({ existingError: { message: 'boom' } });
    const err = await httpError(t.service.save(admin, dto()));
    expect(err.status).toBe(500);
    expect(String(err.body['message'])).not.toContain('boom');
    expect(t.upsertPayloads).toHaveLength(0);
  });

  it('a write failure is a 500 without DB text and audits nothing', async () => {
    const t = build({ saveError: { message: 'boom' } });
    const err = await httpError(t.service.save(admin, dto()));
    expect(err.status).toBe(500);
    expect(String(err.body['message'])).not.toContain('boom');
    expect(t.rpcCalls).toHaveLength(0);
  });
});
