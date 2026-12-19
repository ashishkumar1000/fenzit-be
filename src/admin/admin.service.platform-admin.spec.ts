import {
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { AdminService } from './admin.service';

const caller: RequestUser = {
  userId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
  tenantId: null,
  role: null,
  platformAdmin: true,
  rawJwt: 'jwt',
};

describe('AdminService.setPlatformAdmin', () => {
  let service: AdminService;
  let from: jest.Mock;

  beforeEach(() => {
    from = jest.fn();
    const factory = {
      createAdmin: jest.fn(() => ({ from })),
    } as unknown as SupabaseClientFactory;
    service = new AdminService({} as PgPoolFactory, factory);
  });

  function mockUsers(opts: {
    update?: { data?: unknown; error?: unknown };
    existing?: { data?: unknown; error?: unknown };
  }) {
    const updateChain: Record<string, jest.Mock> = {};
    for (const method of ['eq', 'neq', 'select']) {
      updateChain[method] = jest.fn(() => updateChain);
    }
    updateChain.select = jest.fn(() =>
      Promise.resolve({
        data: opts.update?.data ?? null,
        error: opts.update?.error ?? null,
      }),
    );
    const selectChain: Record<string, jest.Mock> = {};
    selectChain.eq = jest.fn(() => selectChain);
    selectChain.maybeSingle = jest.fn(() =>
      Promise.resolve({
        data: opts.existing?.data ?? null,
        error: opts.existing?.error ?? null,
      }),
    );
    const update = jest.fn(() => updateChain);
    const select = jest.fn(() => selectChain);
    from.mockImplementation((table: string) => {
      if (table !== 'users') throw new Error(`unexpected table ${table}`);
      return { update, select };
    });
    return { update, select, updateChain, selectChain };
  }

  it('refuses to change your own flag, comparing uuids case-insensitively', async () => {
    const error = await service
      .setPlatformAdmin(caller, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', false)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual({
      error_code: ErrorCode.PLATFORM_ADMIN_SELF,
      message:
        'You cannot change your own platform-admin flag here — ask another platform admin',
    });
    expect(from).not.toHaveBeenCalled();
  });

  it('updates another user and returns the new flag', async () => {
    const users = mockUsers({ update: { data: [{ id: 'user-2' }] } });

    await expect(
      service.setPlatformAdmin(caller, 'user-2', true),
    ).resolves.toEqual({ userId: 'user-2', platformAdmin: true });
    expect(users.update).toHaveBeenCalledWith({ platform_admin: true });
    expect(users.updateChain.eq).toHaveBeenCalledWith('id', 'user-2');
    expect(users.updateChain.neq).toHaveBeenCalledWith('platform_admin', true);
    expect(users.updateChain.select).toHaveBeenCalledWith('id');
    expect(users.select).not.toHaveBeenCalled();
  });

  it('maps a failed update to a 500', async () => {
    mockUsers({ update: { error: { code: '08006' } } });

    const error = await service
      .setPlatformAdmin(caller, 'user-2', true)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to update the account',
    });
  });

  it('answers idempotently when the flag already holds the requested value', async () => {
    const users = mockUsers({
      update: { data: [] },
      existing: { data: { platform_admin: true } },
    });

    await expect(
      service.setPlatformAdmin(caller, 'user-2', true),
    ).resolves.toEqual({ userId: 'user-2', platformAdmin: true });
    expect(users.select).toHaveBeenCalledWith('platform_admin');
    expect(users.selectChain.eq).toHaveBeenCalledWith('id', 'user-2');
    expect(users.selectChain.maybeSingle).toHaveBeenCalled();
  });

  it('answers 404 when the user does not exist', async () => {
    mockUsers({ update: { data: [] }, existing: { data: null } });

    const error = await service
      .setPlatformAdmin(caller, 'user-missing', true)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toEqual({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'No such user',
    });
  });
});
