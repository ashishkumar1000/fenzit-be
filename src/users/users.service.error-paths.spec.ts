import {
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { CustomersService } from '../customers/customers.service';
import type { JobsService } from '../jobs/jobs.service';
import type { StorageService } from '../storage/storage.service';
import { UsersService } from './users.service';

const technician: RequestUser = {
  userId: 'tech-uuid',
  tenantId: 'tenant-uuid',
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const savedProfile = { role: Role.EMPLOYEE };

function thenable(result: unknown) {
  const b: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'in', 'order', 'returns']) {
    b[method] = jest.fn(() => b);
  }
  b.then = (
    resolve: (v: unknown) => unknown,
    reject?: (e: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  return b;
}

describe('UsersService.errorPaths', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('updateMyProfile failure mapping and best-effort audit', () => {
    let query: jest.Mock;
    let rpc: jest.Mock;
    let service: UsersService;
    let getMyProfile: jest.SpyInstance;

    beforeEach(() => {
      query = jest.fn(async (sql: string) => {
        if (sql.includes('from public.memberships'))
          return {
            rows: [
              {
                user_id: 'tech-uuid',
                employee_code: 'EMP-001',
                join_date: null,
                exit_date: null,
                pan: null,
                date_of_birth: null,
                father_name: null,
                mother_name: null,
                spouse_name: null,
                pf_account_number: null,
                uan_number: null,
                esi_number: null,
                designation: null,
                department: null,
                bank_account_number: null,
                ifsc_code: null,
                bank_name: null,
              },
            ],
            rowCount: 1,
          };
        return { rows: [], rowCount: 1 };
      });
      rpc = jest.fn().mockResolvedValue({ error: null });
      const pg = {
        withTransaction: jest.fn((fn: (tx: { query: jest.Mock }) => unknown) =>
          fn({ query }),
        ),
      };
      service = new UsersService(
        {
          createAdmin: () => ({ rpc }),
        } as unknown as SupabaseClientFactory,
        {} as CustomersService,
        {} as JobsService,
        {} as StorageService,
        pg as unknown as PgPoolFactory,
      );
      getMyProfile = jest
        .spyOn(service, 'getMyProfile')
        .mockResolvedValue(savedProfile as never);
    });

    it('refuses work details when the caller has no membership row', async () => {
      query.mockResolvedValue({ rows: [], rowCount: 0 });

      const error = await service
        .updateMyProfile(technician, { fatherName: 'Ramesh' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).getResponse()).toEqual({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'You are not a member of this company',
      });
      expect(getMyProfile).not.toHaveBeenCalled();
    });

    it('maps the users_email_format check to a 422 validation error', async () => {
      query.mockImplementation(async (sql: string) => {
        if (sql.includes('update public.users'))
          throw Object.assign(new Error('bad email'), {
            code: '23514',
            constraint: 'users_email_format',
          });
        return { rows: [], rowCount: 1 };
      });

      const error = await service
        .updateMyProfile(technician, { email: 'not-an-email' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(UnprocessableEntityException);
      expect((error as UnprocessableEntityException).getResponse()).toEqual({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'Enter a valid email address',
      });
    });

    it('does not mislabel another check-constraint violation as an email error', async () => {
      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      query.mockImplementation(async (sql: string) => {
        if (sql.includes('update public.users'))
          throw Object.assign(new Error('other check'), {
            code: '23514',
            constraint: 'users_name_check',
          });
        return { rows: [], rowCount: 1 };
      });

      const error = await service
        .updateMyProfile(technician, { name: 'Ravi' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getResponse()).toEqual({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to update profile',
      });
      expect(logger).toHaveBeenCalledWith('Failed to update own profile:', {
        error: expect.any(Error) as unknown,
      });
    });

    it('keeps the save successful when the audit RPC returns an error and logs it', async () => {
      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      rpc.mockResolvedValue({ error: { message: 'audit down' } });

      await expect(
        service.updateMyProfile(technician, { name: 'Ravi K' }),
      ).resolves.toBe(savedProfile);
      expect(logger).toHaveBeenCalledWith(
        'Failed to write the profile audit entry:',
        { error: { message: 'audit down' } },
      );
    });

    it('keeps the save successful when the audit RPC throws and logs it', async () => {
      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      rpc.mockRejectedValue(new Error('audit unreachable'));

      await expect(
        service.updateMyProfile(technician, { name: 'Ravi K' }),
      ).resolves.toBe(savedProfile);
      expect(logger).toHaveBeenCalledWith(
        'Failed to write the profile audit entry:',
        { error: expect.any(Error) as unknown },
      );
    });
  });

  describe('getMyProfile job embed member-read failure', () => {
    it('maps a rejected company-member read to a shaped 500', async () => {
      const logger = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const failingMembers = {
        select: () => failingMembers,
        eq: () => failingMembers,
        order: () => failingMembers,
        in: () => failingMembers,
        then: (
          resolve: (v: unknown) => unknown,
          reject?: (e: unknown) => unknown,
        ) =>
          Promise.reject(new Error('members unavailable')).then(
            resolve,
            reject,
          ),
      };
      const empty = () => thenable({ data: [], error: null });
      const admin = {
        from: jest.fn((table: string) => {
          if (table === 'memberships') return failingMembers;
          if (table === 'user_skills' || table === 'customers') return empty();
          throw new Error(`unexpected table ${table}`);
        }),
      };
      const service = new UsersService(
        { createAdmin: () => admin } as unknown as SupabaseClientFactory,
        {} as CustomersService,
        {} as JobsService,
        {} as StorageService,
        {} as PgPoolFactory,
      );
      const embed = (
        service as unknown as {
          embedProfileJobs(
            admin: unknown,
            tenantId: string,
            rows: unknown[],
          ): Promise<unknown>;
        }
      ).embedProfileJobs.bind(service);

      const error = await embed(admin, 'tenant-uuid', [
        { technician_id: 'tech-1', customer_id: 'cust-1' },
      ]).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getResponse()).toEqual({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to fetch profile',
      });
      expect(logger).toHaveBeenCalledWith(
        'Failed to fetch profile job embeds:',
        expect.objectContaining({
          usersError: expect.any(Error) as unknown,
        }),
      );
    });
  });
});
