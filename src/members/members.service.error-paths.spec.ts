import { NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { StorageService } from '../storage/storage.service';
import { MembersService } from './members.service';

const caller: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function failingAdmin() {
  const from = jest.fn(() => {
    const builder: Record<string, unknown> = {};
    for (const name of ['select', 'eq', 'neq', 'in', 'order', 'range']) {
      builder[name] = jest.fn(() => builder);
    }
    builder['then'] = (
      resolve: (v: unknown) => void,
      reject: (e: unknown) => void,
    ) =>
      Promise.resolve({ data: null, error: new Error('db down') }).then(
        resolve,
        reject,
      );
    return builder;
  });
  return { admin: { from, rpc: jest.fn() }, from };
}

function buildWith(
  pgWork: (work: (tx: PoolClient) => Promise<unknown>) => unknown,
) {
  const { admin, from } = failingAdmin();
  const factory = {
    createAdmin: jest.fn(() => admin),
  } as unknown as jest.Mocked<SupabaseClientFactory>;
  const pg = { withTransaction: jest.fn(pgWork) } as unknown as PgPoolFactory;
  const storage = {
    presignReadUrl: jest.fn(),
  } as unknown as StorageService;
  return {
    service: new MembersService(factory, storage, pg),
    pg,
    factory,
    from,
  };
}

const errorDetails = (err: unknown) => ({
  status: (err as { status?: number }).status,
  body: (err as { getResponse?: () => unknown }).getResponse?.(),
});

describe('MembersService — tenant guard before any read or write', () => {
  const noTenant = { ...caller, tenantId: null };
  const cases: Array<[string, (s: MembersService) => Promise<unknown>]> = [
    ['getMember', (s) => s.getMember(noTenant, 'member-1')],
    ['setActive', (s) => s.setActive(noTenant, 'member-1', false)],
    ['changeRole', (s) => s.changeRole(noTenant, 'member-1', 'viewer')],
    ['remove', (s) => s.remove(noTenant, 'member-1')],
    ['setManager', (s) => s.setManager(noTenant, 'member-1', null)],
    [
      'updateEmployment',
      (s) => s.updateEmployment(noTenant, 'member-1', { designation: 'Lead' }),
    ],
  ];

  it.each(cases)(
    '%s refuses with 400 VALIDATION_ERROR and touches no store',
    async (_name, call) => {
      const { service, pg, factory } = buildWith(async (work) =>
        work({} as PoolClient),
      );

      const err = await call(service).catch((e: unknown) => e);

      expect(errorDetails(err)).toEqual({
        status: 400,
        body: {
          error_code: 'VALIDATION_ERROR',
          message:
            'Please finish setting up your company before managing employees.',
        },
      });
      expect(pg.withTransaction).not.toHaveBeenCalled();
      expect(factory.createAdmin).not.toHaveBeenCalled();
    },
  );
});

describe('MembersService — error mapping', () => {
  it('list wraps an unexpected read failure in 500 without leaking it', async () => {
    const { service } = buildWith(async (work) => work({} as PoolClient));

    const err = await service.list(caller).catch((e: unknown) => e);

    expect(errorDetails(err)).toEqual({
      status: 500,
      body: {
        error_code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to list members',
      },
    });
  });

  it('getMember wraps an unexpected read failure in 500 (not 404)', async () => {
    const { service } = buildWith(async (work) => work({} as PoolClient));

    const err = await service
      .getMember(caller, 'member-1')
      .catch((e: unknown) => e);

    expect(errorDetails(err)).toEqual({
      status: 500,
      body: {
        error_code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to read the member',
      },
    });
  });

  it('getEmployment wraps a pg read failure in 500 without leaking the code', async () => {
    const { service } = buildWith(async () => {
      throw Object.assign(new Error('connection down'), { code: '08006' });
    });

    const err = await service
      .getEmployment(caller, 'member-1')
      .catch((e: unknown) => e);

    expect(errorDetails(err)).toEqual({
      status: 500,
      body: {
        error_code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to read the employment record',
      },
    });
  });

  it('updateEmployment answers 404 when the person is not a member, before any write', async () => {
    const queries: string[] = [];
    const tx = {
      query: jest.fn((sql: string) => {
        queries.push(sql);
        return { rows: [], rowCount: 0 };
      }),
    };
    const { service } = buildWith(async (work) =>
      work(tx as unknown as PoolClient),
    );

    const err = await service
      .updateEmployment(caller, 'member-1', { designation: 'Lead' })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(NotFoundException);
    expect(errorDetails(err)).toEqual({
      status: 404,
      body: {
        error_code: 'RESOURCE_NOT_FOUND',
        message: 'The person is not a member of this company',
      },
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('from public.memberships');
  });

  it('setDisabled maps an unmapped database error to 500 with the fallback copy', async () => {
    const { service, factory } = buildWith(async (work) =>
      work({} as PoolClient),
    );
    const rpc = jest.fn().mockResolvedValue({
      data: null,
      error: { code: 'XX999', message: 'raw database detail' },
    });
    (factory.createAdmin as unknown as jest.Mock).mockReturnValue({ rpc });

    const err = await service
      .setDisabled(caller, 'member-1', true)
      .catch((e: unknown) => e);

    expect(rpc).toHaveBeenCalledWith('set_user_disabled', {
      p_caller: 'admin-1',
      p_user_id: 'member-1',
      p_disabled: true,
    });
    expect(errorDetails(err)).toEqual({
      status: 500,
      body: {
        error_code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to update the account',
      },
    });
  });
});

describe('MembersService — audit log mapping edges', () => {
  function auditService(result: { data: unknown; error: unknown }) {
    const builder: Record<string, unknown> = {};
    for (const name of ['select', 'eq', 'order', 'limit', 'or', 'lt']) {
      builder[name] = jest.fn(() => builder);
    }
    builder['then'] = (
      resolve: (v: unknown) => void,
      reject: (e: unknown) => void,
    ) => Promise.resolve(result).then(resolve, reject);
    const factory = {
      createAdmin: jest.fn(() => ({ from: jest.fn(() => builder) })),
    } as unknown as SupabaseClientFactory;
    const storage = {
      presignReadUrl: jest.fn(),
    } as unknown as StorageService;
    return new MembersService(factory, storage, {} as PgPoolFactory);
  }

  const platformAdmin: RequestUser = {
    userId: 'staff-1',
    tenantId: null,
    role: null,
    platformAdmin: true,
    rawJwt: 'jwt',
  };

  it('maps a null audit page to an empty list', async () => {
    const service = auditService({ data: null, error: null });

    await expect(
      service.auditLog(caller, undefined, undefined),
    ).resolves.toEqual([]);
  });

  it('maps a platform audit row with null tenant and target to null fields and empty details', async () => {
    const service = auditService({
      data: [
        {
          id: 'audit-1',
          created_at: '2026-12-01T10:00:00.000Z',
          actor_user_id: 'staff-1',
          actor_is_platform_admin: true,
          tenant_id: null,
          action: 'platform.action',
          target_user_id: null,
          details: null,
        },
      ],
      error: null,
    });

    await expect(
      service.auditLog(platformAdmin, undefined, undefined),
    ).resolves.toEqual([
      {
        id: 'audit-1',
        createdAt: '2026-12-01T10:00:00.000Z',
        actorUserId: 'staff-1',
        actorIsPlatformAdmin: true,
        tenantId: null,
        action: 'platform.action',
        targetUserId: null,
        details: {},
      },
    ]);
  });
});
