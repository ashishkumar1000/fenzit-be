import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { DeductionHeadsService } from './deduction-heads.service';

/**
 * DeductionHeadsService gaps: the list happy path, and the read/write
 * failures for list, save existence probe, deactivate update and resume
 * existence probe — every one a 500 with plain copy and no audit row.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const headRow = (over: Record<string, unknown> = {}) => ({
  id: 'h1',
  tenant_id: 'tenant-1',
  name: 'Professional Tax',
  kind: 'flat',
  amount: '200.00',
  basis: null,
  effective_from: '2026-09-01',
  active: true,
  updated_at: '2026-11-17T00:00:00Z',
  ...over,
});

function setup(opts: {
  list?: { data: unknown; error: unknown };
  ordered?: boolean;
  existing?: { data: unknown; error: unknown };
  update?: { data: unknown; error: unknown };
}) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  const from = jest.fn((table: string) => {
    if (table !== 'payroll_deduction_heads') {
      throw new Error(`unexpected table ${table}`);
    }
    const state = { ordered: false, updated: false, upserted: false };
    const result = () => {
      if (opts.ordered || state.ordered) {
        return opts.list ?? { data: [], error: null };
      }
      if (state.updated) return opts.update ?? { data: null, error: null };
      if (state.upserted) return { data: null, error: null };
      return opts.existing ?? { data: null, error: null };
    };
    const qb: Record<string, unknown> = {};
    qb['select'] = jest.fn(() => qb);
    qb['eq'] = jest.fn(() => qb);
    qb['order'] = jest.fn(() => {
      state.ordered = true;
      return qb;
    });
    qb['update'] = jest.fn(() => {
      state.updated = true;
      return qb;
    });
    qb['upsert'] = jest.fn(() => {
      state.upserted = true;
      return qb;
    });
    qb['maybeSingle'] = jest.fn(() => Promise.resolve(result()));
    qb['single'] = jest.fn(() => Promise.resolve(result()));
    qb['then'] = (
      resolve: (v: unknown) => unknown,
      reject: (e: unknown) => unknown,
    ) => Promise.resolve().then(result).then(resolve, reject);
    return qb;
  });
  const rpc = jest.fn((fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, ...args });
    return Promise.resolve({ data: null, error: null });
  });
  const factory = { createAdmin: jest.fn(() => ({ from, rpc })) };
  return {
    service: new DeductionHeadsService(factory as never),
    rpcCalls,
  };
}

async function errorOf(promise: Promise<unknown>) {
  const err = await promise.catch((e: unknown) => e);
  return {
    status: (err as { status?: number }).status ?? 0,
    body: ((err as { getResponse?: () => unknown })?.getResponse?.() ??
      {}) as Record<string, unknown>,
  };
}

describe('DeductionHeadsService — list and failure branches', () => {
  it('lists every dated head revision mapped to the API view', async () => {
    const { service } = setup({
      list: { data: [headRow()], error: null },
    });
    await expect(service.list(user)).resolves.toEqual([
      {
        id: 'h1',
        name: 'Professional Tax',
        kind: 'flat',
        amount: '200.00',
        basis: null,
        effectiveFrom: '2026-09-01',
        active: true,
        updatedAt: '2026-11-17T00:00:00Z',
      },
    ]);
  });

  it('turns a failed list read into a 500 without DB text', async () => {
    const { service } = setup({
      list: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(service.list(user));
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to load the deduction heads');
  });

  it('turns a failed save existence probe into a 500 and writes nothing', async () => {
    const { service, rpcCalls } = setup({
      existing: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(
      service.save(user, {
        name: 'PT',
        kind: 'flat',
        amount: '200',
        effectiveFrom: '2026-09-01',
      } as never),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to save the deduction head');
    expect(rpcCalls).toHaveLength(0);
  });

  it('turns a failed deactivate update into a 500 and audits nothing', async () => {
    const { service, rpcCalls } = setup({
      update: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(
      service.deactivate(user, 'h1', true),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to deactivate the deduction head');
    expect(rpcCalls).toHaveLength(0);
  });

  it('turns a failed resume existence probe into a 500', async () => {
    const { service, rpcCalls } = setup({
      existing: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(service.resume(user, 'h1'));
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to resume the deduction head');
    expect(rpcCalls).toHaveLength(0);
  });

  it('refuses a head id that belongs to no company with 404 RESOURCE_NOT_FOUND', async () => {
    const { service } = setup({
      existing: { data: null, error: null },
      update: { data: null, error: null },
    });
    const { status, body } = await errorOf(service.resume(user, 'h1'));
    expect(status).toBe(404);
    expect(body['error_code']).toBe(ErrorCode.RESOURCE_NOT_FOUND);
  });
});
