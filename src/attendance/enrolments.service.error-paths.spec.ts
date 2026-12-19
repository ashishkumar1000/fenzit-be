import { HttpException, InternalServerErrorException } from '@nestjs/common';
import { EnrolmentsService } from './enrolments.service';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { StorageService } from '../storage/storage.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';

jest.mock('../members/write-guard', () => ({
  assertMayEditPay: jest.fn().mockResolvedValue(undefined),
  assertSubjectWritable: jest.fn().mockResolvedValue(undefined),
}));

const TENANT = '00000000-0000-4000-8000-0000000000c5';
const EMPLOYEE = '00000000-0000-4000-8000-0000000000e1';
const OFFICE = '00000000-0000-4000-8000-0000000000a1';

const owner: RequestUser = {
  userId: 'owner-uuid',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'mock-jwt',
};

const memberRow = {
  id: 'membership-1',
  user_id: EMPLOYEE,
  role: 'employee',
  status: 'active',
  employee_code: 'E-001',
  created_at: '2026-09-01T00:00:00Z',
  job_approval_required: false,
  is_owner: false,
  users: {
    name: 'Ravi',
    email: null,
    country_code: '+91',
    phone_number: '9876543210',
    disabled: false,
    avatar_key: null,
  },
};

function thenableChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ['select', 'eq', 'neq', 'in', 'order']) {
    chain[m] = jest.fn(() => chain);
  }
  (chain as unknown as { then: unknown }).then = jest.fn(
    (resolve: (v: unknown) => unknown) => resolve(result),
  );
  return chain;
}

describe('EnrolmentsService error and roster edges', () => {
  const storageStub = {
    presignReadUrl: jest.fn((key: string) =>
      Promise.resolve(`https://signed.example/${key}`),
    ),
  } as unknown as StorageService;

  function serviceWith(admin: unknown, tx?: unknown) {
    return new EnrolmentsService(
      { createAdmin: () => admin } as unknown as SupabaseClientFactory,
      {
        withTransaction: (work: (client: unknown) => Promise<unknown>) =>
          tx ? work(tx) : work({ query: jest.fn() }),
      } as unknown as PgPoolFactory,
      storageStub,
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('maps a members read failure to a 500', async () => {
    const memberships = thenableChain({
      data: null,
      error: { message: 'db down' },
    });
    const from = jest.fn(() => memberships);
    const service = serviceWith({ from });

    const error = await service
      .listEnrolments(owner)
      .catch((e: InternalServerErrorException) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        error_code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to read enrolments',
      },
    );
    expect(from).toHaveBeenCalledWith('memberships');
    expect(from).not.toHaveBeenCalledWith('attendance_access_state');
  });

  it('returns an empty roster without reading the view when there are no employees', async () => {
    const memberships = thenableChain({ data: [], error: null });
    const from = jest.fn(() => memberships);
    const service = serviceWith({ from });

    await expect(service.listEnrolments(owner)).resolves.toEqual([]);
    expect(from).not.toHaveBeenCalledWith('attendance_access_state');
  });

  it('maps an access-state view read failure to a 500', async () => {
    const memberships = thenableChain({ data: [memberRow], error: null });
    const states = thenableChain({
      data: null,
      error: { message: 'state down' },
    });
    const from = jest.fn((table: string) =>
      table === 'memberships' ? memberships : states,
    );
    const service = serviceWith({ from });

    const error = await service
      .listEnrolments(owner)
      .catch((e: InternalServerErrorException) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        message: 'Failed to read enrolments',
      },
    );
    expect(from).toHaveBeenCalledWith('attendance_access_state');
  });

  it('refuses reassigning to an archived office with 409 ATTENDANCE_OFFICE_ARCHIVED', async () => {
    const tx = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('attendance_lock_')) return { rows: [] };
        if (sql.includes('attendance_today')) {
          return { rows: [{ today: '2026-10-02' }] };
        }
        if (sql.includes('select u.id, u.name')) {
          return { rows: [{ id: EMPLOYEE, name: 'Ravi', status: 'active' }] };
        }
        if (sql.includes('attendance_offices')) {
          return {
            rows: [
              {
                id: OFFICE,
                name: 'Andheri West',
                archived_at: '2026-09-20T00:00:00+00:00',
              },
            ],
          };
        }
        throw new Error(`unclassified query: ${sql}`);
      }),
    };
    const service = serviceWith({ from: jest.fn() }, tx);

    const error = await service
      .reassignOffice(owner, EMPLOYEE, { officeId: OFFICE } as never)
      .catch((e: HttpException) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(409);
    expect((error as HttpException).getResponse()).toMatchObject({
      error_code: 'ATTENDANCE_OFFICE_ARCHIVED',
      message: 'Andheri West is archived. Pick an active office.',
    });
  });

  it('maps a generic attendance_today failure to a 500 (not a raw error)', async () => {
    const tx = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('attendance_lock_')) return { rows: [] };
        if (sql.includes('attendance_today')) {
          throw new Error('connection reset');
        }
        throw new Error(`unclassified query: ${sql}`);
      }),
    };
    const service = serviceWith({ from: jest.fn() }, tx);

    const error = await service
      .setEnrolment(owner, EMPLOYEE, { officeId: OFFICE } as never)
      .catch((e: InternalServerErrorException) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        error_code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to resolve tenant date',
      },
    );
  });
});
