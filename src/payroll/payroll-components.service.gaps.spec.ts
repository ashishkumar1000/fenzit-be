import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollComponentsService } from './payroll-components.service';

/** Components failure branches: basic-index races, duplicate-name 23505 and
 * generic write/read/deactivation probe failures (plain copy, no audit). */
const TENANT = 'tenant-1';
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const component = (over: Record<string, unknown> = {}) => ({
  id: 'c1',
  tenant_id: TENANT,
  name: 'Basic',
  is_basic: true,
  active: true,
  created_at: '2026-11-17T00:00:00Z',
  updated_at: '2026-11-17T00:00:00Z',
  ...over,
});
const row = (over: Record<string, unknown> = {}) => ({
  data: component({
    id: 'c2',
    name: 'HRA',
    is_basic: false,
    active: true,
    ...over,
  }),
  error: null,
});

type Result = { data?: unknown; error?: unknown; count?: number };
type Handlers = {
  componentRow?: Result;
  duplicateProbe?: Result;
  basicQueue?: Result[];
  insert?: Result;
  update?: Result;
  structureCount?: Result;
  referenceRows?: Result;
  nameRows?: Result;
};

function setup(opts: Handlers) {
  const rpcCalls: Array<Record<string, unknown>> = [];
  const basicQueue = [...(opts.basicQueue ?? [])];
  const from = jest.fn((table: string) => {
    const state: {
      cols: string;
      eqs: Array<[string, unknown]>;
      count: boolean;
      insert: boolean;
      update: boolean;
      delete: boolean;
      ordered: boolean;
    } = {
      cols: '',
      eqs: [],
      count: false,
      insert: false,
      update: false,
      delete: false,
      ordered: false,
    };
    const resolve = (): Result => {
      if (table === 'salary_components') {
        if (state.insert) return opts.insert ?? { data: null, error: null };
        if (state.update) return opts.update ?? { data: null, error: null };
        if (state.ordered) return { data: [], error: null };
        if (state.cols === 'id') {
          return opts.duplicateProbe ?? { data: null, error: null };
        }
        if (state.eqs.some(([c]) => c === 'is_basic')) {
          return basicQueue.shift() ?? { data: null, error: null };
        }
        return opts.componentRow ?? { data: null, error: null };
      }
      if (table === 'salary_structures') {
        if (state.count) {
          return opts.structureCount ?? { data: null, count: 0, error: null };
        }
        return opts.referenceRows ?? { data: [], error: null };
      }
      if (table === 'memberships') {
        return opts.nameRows ?? { data: [], error: null };
      }
      throw new Error(`unexpected table ${table}`);
    };
    const qb: Record<string, unknown> = {};
    qb['select'] = jest.fn((cols: string, options?: { count?: string }) => {
      state.cols = cols;
      if (options?.count === 'exact') state.count = true;
      return qb;
    });
    qb['eq'] = jest.fn((col: string, val: unknown) => {
      state.eqs.push([col, val]);
      return qb;
    });
    for (const m of ['neq', 'order', 'range', 'in', 'contains']) {
      qb[m] = jest.fn(() => qb);
    }
    qb['insert'] = jest.fn(() => {
      state.insert = true;
      return qb;
    });
    qb['update'] = jest.fn(() => {
      state.update = true;
      return qb;
    });
    qb['maybeSingle'] = jest.fn(() => Promise.resolve(resolve()));
    qb['single'] = jest.fn(() => Promise.resolve(resolve()));
    qb['then'] = (
      resolvePromise: (v: unknown) => unknown,
      reject: (e: unknown) => unknown,
    ) => Promise.resolve().then(resolve).then(resolvePromise, reject);
    return qb;
  });
  const rpc = jest.fn((fn: string, args: Record<string, unknown>) => {
    rpcCalls.push({ fn, ...args });
    return Promise.resolve({ data: null, error: null });
  });
  const factory = { createAdmin: jest.fn(() => ({ from, rpc })) };
  const service = new PayrollComponentsService(factory as never);
  return { service, rpcCalls };
}

async function errorOf(promise: Promise<unknown>) {
  const err = await promise.catch((e: unknown) => e);
  return {
    status: (err as { status?: number }).status ?? 0,
    body: ((err as { getResponse?: () => unknown })?.getResponse?.() ??
      {}) as Record<string, unknown>,
  };
}

describe('PayrollComponentsService — failure branches', () => {
  it('create racing the one-basic index with no current basic names a generic conflict', async () => {
    const { service } = setup({
      duplicateProbe: { data: null, error: null },
      basicQueue: [
        { data: null, error: null },
        { data: null, error: null },
      ],
      insert: {
        data: null,
        error: {
          code: '23505',
          message:
            'duplicate key violates unique constraint "salary_components_tenant_basic_uq"',
        },
      },
    });
    const { status, body } = await errorOf(
      service.create(user, { name: 'Other', isBasic: true } as never),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.BASIC_COMPONENT_EXISTS);
    expect(body['message']).toContain('"Another component"');
  });

  it('update racing the one-basic index with no current basic answers the same conflict', async () => {
    const { service } = setup({
      componentRow: row(),
      duplicateProbe: { data: null, error: null },
      basicQueue: [
        { data: null, error: null },
        { data: null, error: null },
      ],
      update: {
        data: null,
        error: {
          code: '23505',
          message:
            'violates unique constraint "salary_components_tenant_basic_uq"',
        },
      },
    });
    const { status, body } = await errorOf(
      service.update(user, 'c2', { isBasic: true } as never),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.BASIC_COMPONENT_EXISTS);
    expect(body['message']).toContain('"Another component"');
  });

  it('update name-duplicate 23505 still answers DUPLICATE_RESOURCE', async () => {
    const { service, rpcCalls } = setup({
      componentRow: row(),
      duplicateProbe: { data: null, error: null },
      update: {
        data: null,
        error: { code: '23505', message: 'salary_components_tenant_name_uq' },
      },
    });
    const { status, body } = await errorOf(
      service.update(user, 'c2', { name: 'Tax' } as never),
    );
    expect(status).toBe(409);
    expect(body['error_code']).toBe(ErrorCode.DUPLICATE_RESOURCE);
    expect(body['message']).toContain('"Tax"');
    expect(rpcCalls).toHaveLength(0);
  });

  it('update maps an unknown write failure to a 500 without DB text', async () => {
    const { service, rpcCalls } = setup({
      componentRow: row(),
      duplicateProbe: { data: null, error: null },
      update: { data: null, error: { code: 'XX000', message: 'db exploded' } },
    });
    const { status, body } = await errorOf(
      service.update(user, 'c2', { active: false } as never),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to update the salary component');
    expect(String(body['message'])).not.toContain('db exploded');
    expect(rpcCalls).toHaveLength(0);
  });

  it('update turns a failed component read into a 500', async () => {
    const { service } = setup({
      componentRow: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(
      service.update(user, 'c1', { active: false } as never),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to read the salary component');
  });

  it('update turns a failed basic-component probe into a 500', async () => {
    const { service } = setup({
      componentRow: row(),
      basicQueue: [{ data: null, error: { message: 'down' } }],
    });
    const { status, body } = await errorOf(
      service.update(user, 'c2', { isBasic: true } as never),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to save the salary component');
  });

  it('update turns a failed duplicate-name probe into a 500', async () => {
    const { service } = setup({
      componentRow: row(),
      duplicateProbe: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(
      service.update(user, 'c2', { name: 'New' } as never),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to save the salary component');
  });

  it('deactivation turns a failed reference count into a 500', async () => {
    const { service } = setup({
      componentRow: row(),
      structureCount: { data: null, count: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(
      service.update(user, 'c2', { active: false } as never),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to update the salary component');
  });

  it('deactivation turns a failed display-rows read into a 500', async () => {
    const { service } = setup({
      componentRow: row(),
      structureCount: { data: null, count: 1, error: null },
      referenceRows: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(
      service.update(user, 'c2', { active: false } as never),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to update the salary component');
  });

  it('deactivation turns a failed employee-name read into a 500', async () => {
    const { service } = setup({
      componentRow: row(),
      structureCount: { data: null, count: 1, error: null },
      referenceRows: { data: [{ membership_id: 'm1' }], error: null },
      nameRows: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(
      service.update(user, 'c2', { active: false } as never),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to update the salary component');
  });
});
