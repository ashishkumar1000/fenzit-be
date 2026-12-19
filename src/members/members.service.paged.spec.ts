import type { PoolClient } from 'pg';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { StorageService } from '../storage/storage.service';
import { MembersService } from './members.service';

jest.mock('./write-guard', () => ({
  assertMayEditPay: jest.fn().mockResolvedValue(undefined),
  assertSubjectWritable: jest.fn().mockResolvedValue(undefined),
  canEditPayFlags: jest.fn().mockResolvedValue(new Map()),
}));

const caller: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

interface MemberOpts {
  id: string;
  userId: string;
  name: string | null;
  code: string;
  status?: string;
  role?: string;
  createdAt?: string;
  approval?: boolean;
  phone?: string;
  activeModule?: boolean;
}

function memberRow(m: MemberOpts) {
  return {
    id: m.id,
    user_id: m.userId,
    role: m.role ?? 'employee',
    status: m.status ?? 'active',
    employee_code: m.code,
    created_at: m.createdAt ?? '2026-01-01T00:00:00Z',
    job_approval_required: m.approval ?? false,
    is_owner: false,
    users: {
      name: m.name,
      email: null,
      country_code: '+91',
      phone_number: m.phone ?? '9000000000',
      disabled: false,
      avatar_key: null,
    },
  };
}

function build(members: MemberOpts[], opts: { error?: unknown } = {}) {
  const modules = members
    .filter((m) => m.activeModule !== undefined && m.activeModule)
    .map((m) => ({ membership_id: m.id, enabled: true }));
  const from = jest.fn((table: string) => {
    const result =
      table === 'memberships'
        ? opts.error
          ? { data: null, error: opts.error }
          : { data: members.map(memberRow), error: null }
        : { data: modules, error: null };
    const builder: Record<string, unknown> = {};
    for (const name of ['select', 'eq', 'neq', 'in', 'order', 'range']) {
      builder[name] = jest.fn(() => builder);
    }
    builder['then'] = (
      resolve: (v: unknown) => void,
      reject: (e: unknown) => void,
    ) => Promise.resolve(result).then(resolve, reject);
    return builder;
  });
  const tx = {
    query: jest.fn((sql: string) => {
      if (sql.includes('select u.node_id, u.ancestor_id')) return { rows: [] };
      if (sql.includes('select d.root_id')) return { rows: [] };
      throw new Error(`unclassified query: ${sql}`);
    }),
  };
  const pg = {
    withTransaction: (work: (client: PoolClient) => Promise<unknown>) =>
      work(tx as unknown as PoolClient),
  } as unknown as PgPoolFactory;
  const factory = {
    createAdmin: jest.fn(() => ({ from })),
  } as unknown as SupabaseClientFactory;
  const storage = {
    presignReadUrl: jest.fn(),
  } as unknown as StorageService;
  return new MembersService(factory, storage, pg);
}

const TEAM: MemberOpts[] = [
  {
    id: 'm-1',
    userId: 'u-1',
    name: 'Zara Ali',
    code: 'EMP-002',
    createdAt: '2026-01-01T00:00:00Z',
    approval: true,
    activeModule: true,
    phone: '9000000001',
  },
  {
    id: 'm-2',
    userId: 'u-2',
    name: 'Amit Sharma',
    code: 'EMP-001',
    status: 'invited',
    role: 'viewer',
    createdAt: '2026-01-02T00:00:00Z',
    activeModule: true,
    phone: '9000000002',
  },
  {
    id: 'm-3',
    userId: 'u-3',
    name: null,
    code: 'EMP-003',
    status: 'deactivated',
    createdAt: '2026-01-03T00:00:00Z',
    phone: '9000000003',
  },
  {
    id: 'm-4',
    userId: 'u-4',
    name: 'Bea',
    code: 'EMP-010',
    role: 'company_admin',
    createdAt: '2026-01-04T00:00:00Z',
    phone: '9000001234',
  },
  {
    id: 'm-5',
    userId: 'u-5',
    name: 'Cara',
    code: 'EMP-004',
    createdAt: '2026-01-05T00:00:00Z',
    approval: true,
    activeModule: true,
    phone: '9000000005',
  },
];

describe('MembersService.listPaged — filters, stats and sorting', () => {
  it('counts the whole team for the stat tiles and defaults to newest join first', async () => {
    const service = build(TEAM);

    const page = await service.listPaged(caller, {});

    expect(page.data.map((m) => m.userId)).toEqual([
      'u-5',
      'u-4',
      'u-3',
      'u-2',
      'u-1',
    ]);
    expect(page.stats).toEqual({
      total: 5,
      active: 3,
      invited: 1,
      deactivated: 1,
      needsApproval: 2,
      byRole: { all: 5, company_admin: 1, employee: 3, viewer: 1 },
      byJobSetting: { all: 5, off: 2, createOnly: 1, approval: 2 },
    });
    expect(page.page).toBe(1);
    expect(page.pageSize).toBe(10);
  });

  it('excludes inactive approval-enabled employees from needsApproval but counts them in byJobSetting.approval', async () => {
    const row = (id: string, status?: string): MemberOpts => ({
      id: `m-${id}`,
      userId: `u-${id}`,
      name: id,
      code: `EMP-${id}`,
      status,
      approval: true,
      activeModule: true,
    });
    const service = build([
      row('active'),
      row('invited', 'invited'),
      row('parked', 'deactivated'),
    ]);

    const page = await service.listPaged(caller, {});

    expect(page.stats.needsApproval).toBe(1);
    expect(page.stats.byJobSetting).toMatchObject({ approval: 3 });
  });

  it.each([
    ['status', { status: 'active' }, ['u-5', 'u-4', 'u-1']],
    ['role', { role: 'employee' }, ['u-5', 'u-3', 'u-1']],
    ['jobSetting approval', { jobSetting: 'approval' }, ['u-5', 'u-1']],
    ['jobSetting create_only', { jobSetting: 'create_only' }, ['u-2']],
    ['jobSetting off', { jobSetting: 'off' }, ['u-4', 'u-3']],
    ['search by name', { search: 'zara' }, ['u-1']],
    ['search by employee code', { search: 'emp-010' }, ['u-4']],
    ['search by phone digits', { search: '0001234' }, ['u-4']],
    ['search with no hit', { search: 'nobody' }, []],
  ])(
    'filters by %s while the stats keep counting the whole team',
    async (_label, query, expected) => {
      const service = build(TEAM);

      const page = await service.listPaged(caller, query as never);

      expect(page.data.map((m) => m.userId)).toEqual(expected);
      expect(page.total).toBe(expected.length);
      expect(page.stats.total).toBe(5);
    },
  );

  it.each([
    ['joined_old', ['u-1', 'u-2', 'u-3', 'u-4', 'u-5']],
    ['name_az', ['u-2', 'u-4', 'u-5', 'u-1', 'u-3']],
    ['name_za', ['u-3', 'u-1', 'u-5', 'u-4', 'u-2']],
    ['code_az', ['u-2', 'u-1', 'u-3', 'u-5', 'u-4']],
    ['code_za', ['u-4', 'u-5', 'u-3', 'u-1', 'u-2']],
  ])('sorts by %s', async (sort, expected) => {
    const service = build(TEAM);

    const page = await service.listPaged(caller, { sort: sort as never });

    expect(page.data.map((m) => m.userId)).toEqual(expected);
  });

  it('places null names last in name order regardless of which side is null', async () => {
    const service = build([
      { id: 'n-1', userId: 'u-null-a', name: null, code: 'EMP-002' },
      { id: 'n-2', userId: 'u-null-b', name: null, code: 'EMP-003' },
      { id: 'n-3', userId: 'u-named', name: 'Aarav', code: 'EMP-001' },
    ]);

    const page = await service.listPaged(caller, { sort: 'name_az' });

    expect(page.data.map((m) => m.userId)).toEqual([
      'u-named',
      'u-null-a',
      'u-null-b',
    ]);
  });

  it('pages the filtered rows and clamps a page past the end to the last page', async () => {
    const service = build(TEAM);

    const middle = await service.listPaged(caller, {
      page: 2,
      pageSize: 2,
    });
    expect(middle.data.map((m) => m.userId)).toEqual(['u-3', 'u-2']);
    expect(middle).toMatchObject({ total: 5, page: 2, pageSize: 2, pages: 3 });

    const beyond = await service.listPaged(caller, { page: 9, pageSize: 2 });
    expect(beyond.data.map((m) => m.userId)).toEqual(['u-1']);
    expect(beyond.page).toBe(3);
  });

  it('answers an empty page for a company with no members', async () => {
    const service = build([]);

    const page = await service.listPaged(caller, {});

    expect(page.data).toEqual([]);
    expect(page).toMatchObject({ total: 0, page: 1, pageSize: 10, pages: 1 });
    expect(page.stats.total).toBe(0);
  });

  it('wraps a read failure in a 500 without leaking the database error', async () => {
    const service = build([], { error: new Error('db down') });

    const err = await service.listPaged(caller, {}).catch((e: unknown) => e);

    expect((err as { status?: number }).status).toBe(500);
    expect((err as { getResponse: () => unknown }).getResponse()).toMatchObject(
      {
        error_code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to list members',
      },
    );
  });
});
