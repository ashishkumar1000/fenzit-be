import {
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { AccountDeletionAdminService } from './account-deletion-admin.service';

describe('AccountDeletionAdminService', () => {
  let from: jest.Mock;
  let service: AccountDeletionAdminService;

  const admin: RequestUser = {
    userId: 'admin-user-id',
    tenantId: null,
    role: null,
    platformAdmin: true,
    rawJwt: 'jwt-token',
  };

  const row = {
    id: 'request-1',
    status: 'open',
    source: 'web',
    created_at: '2026-11-03T10:00:00.000Z',
    reviewed_at: null,
    users: {
      id: 'requester-1',
      name: 'Asha Rai',
      country_code: '+91',
      phone_number: '9876543210',
    },
  };

  beforeEach(() => {
    from = jest.fn();
    const factory = {
      createAdmin: jest.fn().mockReturnValue({ from }),
    } as unknown as SupabaseClientFactory;
    service = new AccountDeletionAdminService(factory);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('list', () => {
    function mockList(result: { data: unknown; error: unknown }) {
      const builder: Record<string, jest.Mock> = {};
      for (const m of ['select', 'eq', 'order', 'limit']) {
        builder[m] = jest.fn().mockReturnValue(builder);
      }
      builder.returns = jest.fn().mockResolvedValue(result);
      from.mockReturnValue(builder);
      return builder;
    }

    it('embeds the requester FK explicitly so the two users FKs are disambiguated', async () => {
      const builder = mockList({ data: [], error: null });

      await service.list();

      expect(from).toHaveBeenCalledWith('account_deletion_requests');
      expect(builder.select).toHaveBeenCalledTimes(1);
      expect(builder.select).toHaveBeenCalledWith(
        expect.stringContaining(
          'users!account_deletion_requests_user_id_fkey!inner(id, name, country_code, phone_number)',
        ),
      );
      // Ambiguous bare users embed (or the reviewed_by FK) would fail upstream.
      expect(builder.select).not.toHaveBeenCalledWith(
        expect.stringContaining('users!inner'),
      );
      expect(builder.select).not.toHaveBeenCalledWith(
        expect.stringContaining('reviewed_by_fkey'),
      );
    });

    it('maps requester fields and request metadata to the public queue shape', async () => {
      mockList({ data: [row], error: null });

      await expect(service.list()).resolves.toEqual([
        {
          id: 'request-1',
          userId: 'requester-1',
          name: 'Asha Rai',
          countryCode: '+91',
          phoneNumber: '9876543210',
          status: 'open',
          source: 'web',
          requestedAt: '2026-11-03T10:00:00.000Z',
          reviewedAt: null,
        },
      ]);
    });

    it('keeps a null name and a resolved reviewed_at intact', async () => {
      mockList({
        data: [
          {
            ...row,
            status: 'completed',
            source: 'app',
            reviewed_at: '2026-11-04T12:30:00.000Z',
            users: { ...row.users, name: null },
          },
        ],
        error: null,
      });

      await expect(service.list('completed')).resolves.toEqual([
        expect.objectContaining({
          name: null,
          status: 'completed',
          source: 'app',
          reviewedAt: '2026-11-04T12:30:00.000Z',
        }),
      ]);
    });

    it('defaults to open requests, oldest first, capped at 50', async () => {
      const builder = mockList({ data: [], error: null });

      await service.list();

      expect(builder.eq).toHaveBeenCalledWith('status', 'open');
      expect(builder.order).toHaveBeenCalledWith('created_at', {
        ascending: true,
      });
      expect(builder.limit).toHaveBeenCalledWith(50);
    });

    it('filters by the requested status', async () => {
      const builder = mockList({ data: [], error: null });

      await service.list('rejected');

      expect(builder.eq).toHaveBeenCalledWith('status', 'rejected');
    });

    it('returns an empty list when there are no rows', async () => {
      mockList({ data: null, error: null });

      await expect(service.list()).resolves.toEqual([]);
    });

    it('throws a 500 internal error and logs when the query fails', async () => {
      const loggerError = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      mockList({ data: null, error: { code: 'PGRST201' } });

      const error = await service.list().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getResponse()).toEqual({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to load deletion requests',
      });
      expect(loggerError).toHaveBeenCalledWith(
        'Failed to load account deletion queue:',
        { error: { code: 'PGRST201' } },
      );
    });
  });

  describe('resolve', () => {
    function updateChain(result: { data: unknown; error: unknown }) {
      const builder: Record<string, jest.Mock> = {};
      for (const m of ['update', 'eq', 'neq', 'select']) {
        builder[m] = jest.fn().mockReturnValue(builder);
      }
      builder.maybeSingle = jest.fn().mockResolvedValue(result);
      return builder;
    }

    function lookupChain(result: { data: unknown; error: unknown }) {
      const builder: Record<string, jest.Mock> = {};
      for (const m of ['select', 'eq']) {
        builder[m] = jest.fn().mockReturnValue(builder);
      }
      builder.maybeSingle = jest.fn().mockResolvedValue(result);
      return builder;
    }

    it('marks a request completed for the acting admin', async () => {
      const update = updateChain({ data: { id: 'request-1' }, error: null });
      from.mockReturnValue(update);

      await expect(
        service.resolve(admin, 'request-1', 'complete'),
      ).resolves.toEqual({ id: 'request-1', status: 'completed' });

      expect(from).toHaveBeenCalledWith('account_deletion_requests');
      const expectedUpdate: Record<string, unknown> = {
        status: 'completed',
        reviewed_by: admin.userId,
        reviewed_at: expect.any(String),
      };
      expect(update.update).toHaveBeenCalledWith(expectedUpdate);
      expect(update.eq).toHaveBeenCalledWith('id', 'request-1');
      expect(update.eq).toHaveBeenCalledWith('status', 'open');
      expect(update.neq).toHaveBeenCalledWith('user_id', admin.userId);
      expect(update.select).toHaveBeenCalledWith('id');
    });

    it('maps the reject action to the rejected status', async () => {
      const update = updateChain({ data: { id: 'request-1' }, error: null });
      from.mockReturnValue(update);

      await expect(
        service.resolve(admin, 'request-1', 'reject'),
      ).resolves.toEqual({ id: 'request-1', status: 'rejected' });
      expect(update.update).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'rejected' }),
      );
    });

    it('throws a 500 internal error when the update fails', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      from.mockReturnValue(
        updateChain({ data: null, error: { code: '42P17' } }),
      );

      const error = await service
        .resolve(admin, 'request-1', 'complete')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getResponse()).toEqual({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to resolve deletion request',
      });
    });

    it('forbids resolving your own deletion request', async () => {
      from
        .mockReturnValueOnce(updateChain({ data: null, error: null }))
        .mockReturnValueOnce(
          lookupChain({
            data: { id: 'request-1', user_id: admin.userId },
            error: null,
          }),
        );

      await expect(
        service.resolve(admin, 'request-1', 'complete'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('throws 404 when the request does not exist', async () => {
      from
        .mockReturnValueOnce(updateChain({ data: null, error: null }))
        .mockReturnValueOnce(lookupChain({ data: null, error: null }));

      await expect(
        service.resolve(admin, 'request-1', 'complete'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws 409 when another admin already resolved the request', async () => {
      from
        .mockReturnValueOnce(updateChain({ data: null, error: null }))
        .mockReturnValueOnce(
          lookupChain({
            data: { id: 'request-1', user_id: 'someone-else' },
            error: null,
          }),
        );

      const error = await service
        .resolve(admin, 'request-1', 'complete')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toEqual({
        error_code: ErrorCode.DELETION_REQUEST_ALREADY_RESOLVED,
        message: 'Deletion request already resolved',
      });
    });

    it('throws a 500 internal error and does not leak the lookup error when the fallback lookup fails', async () => {
      const loggerError = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      from
        .mockReturnValueOnce(updateChain({ data: null, error: null }))
        .mockReturnValueOnce(
          lookupChain({ data: null, error: { code: '57014' } }),
        );

      const error = await service
        .resolve(admin, 'request-1', 'complete')
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getResponse()).toEqual({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to resolve deletion request',
      });
      expect(loggerError).toHaveBeenCalledWith(
        'Failed to look up deletion request:',
        { error: { code: '57014' } },
      );
    });
  });
});
