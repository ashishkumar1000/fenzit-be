import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  UsersService,
  daysLeftInPlan,
  subscriptionAccess,
  type CompanyProfileResponse,
  type UserProfileResponse,
} from './users.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import { CustomersService } from '../customers/customers.service';
import { JobsService } from '../jobs/jobs.service';
import { StorageService } from '../storage/storage.service';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import {
  memberRow,
  membersTable,
  type FilterCall,
  type StubMemberRow,
} from '../../test/helpers/member-rows-stub';
import { PaginatedResponse } from '../common/dto/paginated-response.dto';
import { encodeCursor, decodeCursor } from '../common/utils/cursor.util';
import { getIstDayRange } from '../common/utils/ist-day-range.util';
import { JobStatus } from '../jobs/enums/job-status.enum';

type DbResult = { data: unknown; error: unknown };

// getJobCounts issues FIVE head:true, count:'exact' queries in a fixed order
// (today, upcoming, overdue, completed, cancelled — Story 3.7). The mock keys
// resolved counts on that call order and records every builder call so tests
// can assert the predicates (gte/lt windows, forced status sets, tech scoping).
interface CountBuilder {
  eq: jest.Mock;
  gte: jest.Mock;
  lt: jest.Mock;
  in: jest.Mock;
  technicianIdArg: string | undefined;
  then: (resolve: (v: unknown) => void) => void;
}

// The company-wide shape (company admin, viewer, platform admin, or a person
// with no company) carries the roster; only the employee shape does not.
function expectCompany(
  r: UserProfileResponse,
): asserts r is CompanyProfileResponse {
  if (r.role === Role.EMPLOYEE) throw new Error('expected company shape');
}

/**
 * Pins the server clock for one test. The plan fields (access, daysLeft,
 * renewalDue) are resolved from `validity_until` and Date.now(), so an exact
 * assertion needs a fixed now: on 2026-12-01 the mocked 2027-01-31 end is
 * 61 whole days away.
 */
async function withPinnedClock<T>(
  iso: string,
  fn: () => Promise<T>,
): Promise<T> {
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(iso));
  try {
    return await fn();
  } finally {
    now.mockRestore();
  }
}

/**
 * The employee-app module view (SPEC-employee-app-visibility). No fixture in
 * this suite carries an override, so an empty answer means the catalog
 * default, which for create-jobs is off.
 */
function emptyModuleChain(
  result: { data?: unknown; error?: unknown } = {
    data: [],
    error: null,
  },
) {
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'in']) {
    builder[method] = jest.fn(() => builder);
  }
  builder['then'] = (resolve: (v: unknown) => void) => resolve(result);
  return builder;
}

describe('UsersService', () => {
  let service: UsersService;
  let pgQuery: jest.Mock;
  /** Signs a key as `https://signed.example/<key>`; tests read its calls. */
  const presignSpy = jest.fn((key: string) =>
    Promise.resolve(`https://signed.example/${key}`),
  );
  let supabaseClientFactory: jest.Mocked<SupabaseClientFactory>;
  let customersService: { listCustomers: jest.Mock; countCustomers: jest.Mock };
  let jobsService: { toResponse: jest.Mock };

  const ownerUser: RequestUser = {
    userId: 'owner-uuid',
    tenantId: 'tenant-uuid',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'jwt',
  };

  const technicianUser: RequestUser = {
    userId: 'tech-uuid',
    tenantId: 'tenant-uuid',
    role: Role.EMPLOYEE,
    platformAdmin: false,
    rawJwt: 'jwt',
  };

  // Role and company come from the request user (read from the database by
  // the auth guard); the users row is identity only.
  const ownOwnerRow = {
    id: 'owner-uuid',
    name: 'Ashish',
    country_code: '+91',
    phone_number: '9000000000',
  };

  const ownTechnicianRow = {
    id: 'tech-uuid',
    name: 'Ravi',
    country_code: '+91',
    phone_number: '9111111111',
  };

  // The employee code and status live on the person's membership.
  const ownerMembership = { employee_code: 'EMP-001', status: 'active' };
  const technicianMembership = { employee_code: 'EMP-004', status: 'active' };

  const tenantRow = {
    id: 'tenant-uuid',
    company_name: 'Acme Services',
    gstin: null,
    address: '12 MG Road',
    state_code: 'MH',
    upi_vpa: null,
    // The banner's plan facts (2026-11-27) — deliberately NOT the defaults
    // the code falls back to, so a swapped mapping fails these tests.
    validity_until: '2027-01-31T00:00:00Z',
    plan_name: 'Growth',
    billing_cycle: 'Monthly',
    auto_renews: false,
  };

  const technicianListRows: StubMemberRow[] = [
    (() => {
      const row = memberRow('tech-uuid', {
        name: 'Ravi',
        employeeCode: 'EMP-004',
        phoneNumber: '9111111111',
        createdAt: '2026-06-01T00:00:00Z',
      });
      // one skill uses the object embed shape, another the array embed shape —
      // exercises both normalization branches in the member reader.
      row.users!.user_skills = [
        { skills: { id: 'skill-1', name: 'Plumbing' } },
        {
          skills: [
            { id: 'skill-2', name: 'Electrical' },
            { id: 'skill-3', name: 'Wiring' },
          ],
        },
      ];
      return row;
    })(),
  ];

  const ownSkillsRows = [
    { skills: { name: 'AC Repair' } },
    { skills: [{ name: 'Pest Control' }] },
  ];

  const emptyCustomersPage = new PaginatedResponse([], null);

  function jobRow(id: string, status: string, createdAt: string) {
    return {
      id,
      job_number: `JB-${id}`,
      tenant_id: 'tenant-uuid',
      customer_id: 'cust-1',
      technician_id: 'tech-uuid',
      service_location: 'Loc',
      scheduled_start: createdAt,
      scheduled_end: null,
      status,
      completed_at: null,
      current_step: null,
      priority: 'normal',
      description: null,
      notes_for_technician: null,
      created_at: createdAt,
      updated_at: createdAt,
    };
  }

  beforeEach(async () => {
    // 24-5: the own-hierarchy walk (two reads); empty by default.
    pgQuery = jest.fn().mockResolvedValue({ rows: [] });
    const mockFactory = { create: jest.fn(), createAdmin: jest.fn() };
    customersService = {
      listCustomers: jest.fn().mockResolvedValue(emptyCustomersPage),
      countCustomers: jest.fn().mockResolvedValue(0),
    };
    jobsService = {
      // Deliberately minimal — jobs.service.spec.ts already covers the real
      // row→camelCase mapping; here we only need something identifiable so
      // this test can assert the profile endpoint wired the right rows through.
      toResponse: jest.fn((row: { id: string; status: string }) => ({
        id: row.id,
        status: row.status,
      })),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        { provide: SupabaseClientFactory, useValue: mockFactory },
        { provide: CustomersService, useValue: customersService },
        { provide: JobsService, useValue: jobsService },
        {
          provide: StorageService,
          useValue: { presignReadUrl: presignSpy },
        },
        {
          // 24-5: the profile carries the caller's own hierarchy. The walk's
          // two reads answer empty here; the hierarchy itself is pinned in
          // common/members/hierarchy.spec.ts.
          provide: PgPoolFactory,
          useValue: {
            withTransaction: jest.fn(async (fn: (tx: unknown) => unknown) =>
              fn({ query: pgQuery }),
            ),
          },
        },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
    supabaseClientFactory = module.get(SupabaseClientFactory);
  });

  // ---- per-table mock builders, mirroring the exact chains in users.service.ts ----

  // A lazy stand-in for a supabase-js terminal: PostgREST starts its request
  // when the builder is awaited, not when it is built. `onSubscribe` fires at
  // that moment, so the batch test can pin WHEN a read starts.
  function lazyResult(
    result: DbResult | Promise<DbResult>,
    onSubscribe?: () => void,
  ) {
    return {
      then: (
        resolve: (v: DbResult) => unknown,
        reject?: (e: unknown) => unknown,
      ) => {
        onSubscribe?.();
        return Promise.resolve(result).then(resolve, reject);
      },
    };
  }

  // users.select(...).eq('id',...).single() — the caller's own identity row.
  // A promise is allowed so the batch test can hold this read open.
  function usersTableHandler(
    ownResult: DbResult | Promise<DbResult>,
    onSubscribe?: () => void,
  ) {
    const single = jest.fn(() => lazyResult(ownResult, onSubscribe));
    const eqId = jest.fn().mockReturnValue({ single });
    return { select: jest.fn().mockReturnValue({ eq: eqId }), eqId };
  }

  // memberships: three different reads, told apart by the select() columns.
  //  - 'employee_code, status' ...eq(user_id).eq(tenant_id).maybeSingle():
  //    the caller's own membership.
  //  - columns naming user_skills: the company-member reader for the roster.
  //  - any other member-reader select: the batched job-embed names read.
  // Every member-reader filter is recorded so tests can pin the company
  // filter, the role filter and the removed-member rule.
  function membershipsTableHandler(
    ownMembership: DbResult,
    rosterResult: DbResult,
    batchResult: DbResult,
    onSubscribe?: () => void,
  ) {
    const maybeSingle = jest.fn(() => lazyResult(ownMembership, onSubscribe));
    const ownEqs: unknown[][] = [];
    const ownNode: Record<string, unknown> = { maybeSingle };
    ownNode['eq'] = jest.fn((...args: unknown[]) => {
      ownEqs.push(args);
      return ownNode;
    });
    const reads: Array<{ cols: string; filters: FilterCall[] }> = [];
    const roster = membersTable(rosterResult as never);
    const batch = membersTable(batchResult as never);
    const select = jest.fn((cols: string) => {
      if (cols.startsWith('employee_code')) return ownNode;
      const table = cols.includes('user_skills') ? roster : batch;
      reads.push({ cols, filters: table.filters });
      return table.select(cols);
    });
    return { select, ownEqs, reads };
  }

  // customers.eq('tenant_id',...).in('id', ids) — Story 3.9 batched embed fetch.
  function customersTableHandler(result: DbResult) {
    const inIds = jest.fn().mockResolvedValue(result);
    const eqTenant = jest.fn().mockReturnValue({ in: inIds });
    return {
      select: jest.fn().mockReturnValue({ eq: eqTenant }),
      inIds,
      eqTenant,
    };
  }

  // tenant_business_types: select(...).eq(...).eq(...).returns() — the awaited
  // chain resolves to the pick list (empty when the company chose none). An
  // error result pins the profile's business-types 500.
  function tenantBusinessTypesTableHandler(
    result: DbResult = { data: [], error: null },
    onSubscribe?: () => void,
  ) {
    const builder: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'returns']) {
      builder[m] = jest.fn(() => builder);
    }
    builder.then = (
      resolve: (v: unknown) => unknown,
      reject?: (e: unknown) => unknown,
    ) => {
      onSubscribe?.();
      return Promise.resolve(result).then(resolve, reject);
    };
    return builder;
  }

  function tenantsTableHandler(result: DbResult, onSubscribe?: () => void) {
    const single = jest.fn(() => lazyResult(result, onSubscribe));
    const eq = jest.fn().mockReturnValue({ single });
    return { select: jest.fn().mockReturnValue({ eq }) };
  }

  // user_skills.eq('user_id',...) (own skills)
  // vs user_skills.in('user_id', ids) (Story 3.9 batched embed skills,
  // awaited at .in() — Story 4.2 removed the tenant_skills tenant filter)
  // — dispatched on the select column list.
  function userSkillsTableHandler(ownResult: DbResult, batchResult: DbResult) {
    const select = jest.fn((cols: string) => {
      if (cols.includes('user_id')) {
        const inFn = jest.fn().mockResolvedValue(batchResult);
        return { in: inFn };
      }
      const eq1 = jest.fn().mockResolvedValue(ownResult);
      return { eq: eq1 };
    });
    return { select };
  }

  // jobs.select(JOB_COLUMNS)...limit() (list) vs
  // jobs.select('*', {count:'exact',head:true}).eq(...).gte(...).lt(...).in(...)
  // (count, awaited directly — no .single()/.limit() terminal, so the builder
  // itself must be thenable). Dispatched on whether select()'s 2nd arg has
  // head:true. Counts resolve by call order against the JobCounts keys.
  function jobsTableHandler(
    listResult: DbResult,
    counts: Record<string, number> | { error: unknown },
    countBuilders: CountBuilder[],
    listBuilders: Array<Record<string, jest.Mock>>,
  ) {
    const COUNT_KEYS = [
      'today',
      'upcoming',
      'overdue',
      'completed',
      'cancelled',
      'pending',
    ];
    const select = jest.fn(
      (_cols: string, opts?: { count?: string; head?: boolean }) => {
        if (opts?.head) {
          const index = countBuilders.length;
          const builder = {} as CountBuilder;
          builder.eq = jest.fn((col: string, val: string) => {
            if (col === 'technician_id') builder.technicianIdArg = val;
            return builder;
          });
          builder.gte = jest.fn(() => builder);
          builder.lt = jest.fn(() => builder);
          builder.in = jest.fn(() => builder);
          builder.technicianIdArg = undefined;
          builder.then = (resolve: (v: unknown) => void) => {
            if (counts && 'error' in counts) {
              resolve({
                data: null,
                error: counts.error,
                count: null,
              });
            } else {
              resolve({
                data: null,
                error: null,
                count: counts[COUNT_KEYS[index]] ?? 0,
              });
            }
          };
          countBuilders.push(builder);
          return builder;
        }

        const builder: Record<string, jest.Mock> = {};
        for (const m of ['eq', 'or', 'not', 'order', 'gte', 'lt']) {
          builder[m] = jest.fn().mockReturnValue(builder);
        }
        builder.limit = jest.fn().mockResolvedValue(listResult);
        // Select-column list is recorded so tests can assert the profile's
        // explicit select list still names completed_at (Story 3.7).
        (builder as unknown as { selectCols: string }).selectCols = _cols;
        listBuilders.push(builder);
        return builder;
      },
    );
    return { select };
  }

  function mockAdmin(opts: {
    ownRow?: DbResult | Promise<DbResult>;
    tenant?: DbResult;
    /** Roster rows as the member reader returns them (memberRow(...)). */
    technicians?: DbResult;
    ownMembership?: DbResult;
    ownSkills?: DbResult;
    jobsList?: DbResult;
    jobCounts?: Record<string, number> | { error: unknown };
    /** Member rows for the batched job-embed names (memberRow(...)). */
    batchUsers?: DbResult;
    batchSkills?: DbResult;
    batchCustomers?: DbResult;
    /** tenant_business_types rows (or an error) for the profile's pick list. */
    businessTypes?: DbResult;
    /** 15-7 access view; null data maps to the profile's NO_ATTENDANCE default. */
    accessState?: DbResult;
    /** effective_app_modules_v rows (or an error) for the boot module map. */
    appModules?: DbResult;
  }) {
    const ownRow = opts.ownRow ?? { data: ownOwnerRow, error: null };
    const ownMembership = opts.ownMembership ?? {
      data: ownerMembership,
      error: null,
    };
    const tenant = opts.tenant ?? { data: tenantRow, error: null };
    const technicians = opts.technicians ?? { data: [], error: null };
    const ownSkills = opts.ownSkills ?? { data: [], error: null };
    const jobsList = opts.jobsList ?? { data: [], error: null };
    const jobCounts = opts.jobCounts ?? {
      today: 0,
      upcoming: 0,
      overdue: 0,
      completed: 0,
      cancelled: 0,
      pending: 0,
    };
    // Story 3.9 batched embed fetches — only hit when the jobs page is
    // non-empty.
    const batchUsers = opts.batchUsers ?? { data: [], error: null };
    const batchSkills = opts.batchSkills ?? { data: [], error: null };
    const batchCustomers = opts.batchCustomers ?? { data: [], error: null };

    const countBuilders: CountBuilder[] = [];
    const listBuilders: Array<Record<string, jest.Mock>> = [];
    // Head reads (the batched five) record the moment they are awaited.
    const headReadStarts: string[] = [];

    const usersHandler = usersTableHandler(ownRow, () =>
      headReadStarts.push('users'),
    );
    const membershipsHandler = membershipsTableHandler(
      ownMembership,
      technicians,
      batchUsers,
      () => headReadStarts.push('memberships'),
    );
    const skillsHandler = userSkillsTableHandler(ownSkills, batchSkills);
    const customersHandler = customersTableHandler(batchCustomers);
    const tenantsHandler = tenantsTableHandler(tenant, () =>
      headReadStarts.push('tenants'),
    );

    const from = jest.fn((table: string) => {
      if (table === 'effective_app_modules_v')
        return emptyModuleChain(opts.appModules ?? { data: [], error: null });
      if (table === 'users') return usersHandler;
      if (table === 'memberships') return membershipsHandler;
      if (table === 'tenants') return tenantsHandler;
      if (table === 'tenant_business_types')
        return tenantBusinessTypesTableHandler(opts.businessTypes, () =>
          headReadStarts.push('tenant_business_types'),
        );
      if (table === 'user_skills') return skillsHandler;
      if (table === 'customers') return customersHandler;
      if (table === 'attendance_access_state') {
        // 15-7: select(*).eq(user_id).eq(tenant_id).maybeSingle() — the
        // awaited chain resolves to the queued result.
        const builder: Record<string, jest.Mock> = {};
        for (const m of ['select', 'eq', 'maybeSingle']) {
          builder[m] = jest
            .fn()
            .mockImplementation(() =>
              m === 'maybeSingle'
                ? Promise.resolve(
                    opts.accessState ?? { data: null, error: null },
                  )
                : builder,
            );
        }
        return builder;
      }
      if (table === 'jobs') {
        return jobsTableHandler(
          jobsList,
          jobCounts,
          countBuilders,
          listBuilders,
        );
      }
      throw new Error(`unexpected table ${table}`);
    });

    supabaseClientFactory.createAdmin.mockReturnValue({ from } as never);
    return {
      from,
      countBuilders,
      listBuilders,
      headReadStarts,
      usersHandler,
      membershipsHandler,
      skillsHandler,
      customersHandler,
      tenantsHandler,
    };
  }

  describe('getMyProfile — photo links', () => {
    beforeEach(() => {
      presignSpy.mockClear();
    });

    it('gives each owner-roster technician with a photo a link, and null to one without', async () => {
      customersService.listCustomers.mockResolvedValue(emptyCustomersPage);
      customersService.countCustomers.mockResolvedValue(0);
      mockAdmin({
        technicians: {
          data: [
            memberRow('tech-a', {
              name: 'Asha',
              avatarKey: 'avatars/tech-a/p.jpg',
            }),
            memberRow('tech-b', { name: 'Bina' }),
          ],
          error: null,
        },
        jobsList: { data: [], error: null },
      });

      const result = await service.getMyProfile(ownerUser, {});

      expectCompany(result);
      expect(result.technicians[0].avatarUrl).toBe(
        'https://signed.example/avatars/tech-a/p.jpg',
      );
      expect(result.technicians[1].avatarUrl).toBeNull();
    });

    it('signs a technician photo only once even when that technician has many roster rows', async () => {
      customersService.listCustomers.mockResolvedValue(emptyCustomersPage);
      customersService.countCustomers.mockResolvedValue(0);
      mockAdmin({
        technicians: {
          data: [
            memberRow('tech-a', { avatarKey: 'avatars/tech-a/p.jpg' }),
            memberRow('tech-a-dup', { avatarKey: 'avatars/tech-a/p.jpg' }),
          ],
          error: null,
        },
        jobsList: { data: [], error: null },
      });

      await service.getMyProfile(ownerUser, {});

      expect(presignSpy).toHaveBeenCalledTimes(1);
      expect(presignSpy).toHaveBeenCalledWith(
        'avatars/tech-a/p.jpg',
        expect.any(Number),
      );
    });
  });

  describe('getMyProfile — own employment and company logo', () => {
    it('maps the caller’s own membership row onto employment', async () => {
      // Every column carries a different value, so a swapped mapping fails.
      const { membershipsHandler } = mockAdmin({
        ownMembership: {
          data: {
            employee_code: 'EMP-009',
            status: 'active',
            join_date: '2026-01-12',
            exit_date: null,
            pan: 'AAAAA1111A',
            date_of_birth: '1990-02-03',
            father_name: 'Raghav',
            mother_name: 'Latha',
            spouse_name: 'Meera',
            pf_account_number: 'PF-77',
            uan_number: 'UAN-88',
            designation: 'Supervisor',
            department: 'Operations',
            bank_account_number: '000111222',
            ifsc_code: 'HDFC0000123',
            bank_name: 'HDFC Bank',
          },
          error: null,
        },
      });

      const result = await service.getMyProfile(ownerUser, {});

      expect(result.employment).toEqual({
        userId: 'owner-uuid',
        employeeCode: 'EMP-009',
        joinDate: '2026-01-12',
        exitDate: null,
        pan: 'AAAAA1111A',
        dateOfBirth: '1990-02-03',
        fatherName: 'Raghav',
        motherName: 'Latha',
        spouseName: 'Meera',
        pfAccountNumber: 'PF-77',
        uanNumber: 'UAN-88',
        designation: 'Supervisor',
        department: 'Operations',
        bankAccountNumber: '000111222',
        ifscCode: 'HDFC0000123',
        bankName: 'HDFC Bank',
      });
      // The select must ask for the columns the mapping reads, or the row
      // arrives without them and the console shows "Not added" everywhere.
      const ownSelect = membershipsHandler.select.mock.calls
        .map((c: unknown[]) => c[0] as string)
        .find((cols) => cols.startsWith('employee_code'))!;
      for (const column of [
        'date_of_birth',
        'father_name',
        'designation',
        'pan',
        'bank_name',
      ]) {
        expect(ownSelect).toContain(column);
      }
    });

    it('signs the company logo the tenant row carries', async () => {
      mockAdmin({
        tenant: {
          data: { ...tenantRow, logo_key: `logos/tenant-uuid/abc.png` },
          error: null,
        },
      });
      presignSpy.mockClear();

      const result = await service.getMyProfile(ownerUser, {});

      expect(result.tenant?.logoUrl).toBe(
        'https://signed.example/logos/tenant-uuid/abc.png',
      );
      expect(presignSpy).toHaveBeenCalledWith(
        'logos/tenant-uuid/abc.png',
        expect.any(Number),
      );
    });

    it('still returns the profile when signing the logo fails', async () => {
      mockAdmin({
        tenant: {
          data: { ...tenantRow, logo_key: `logos/tenant-uuid/abc.png` },
          error: null,
        },
      });
      presignSpy.mockRejectedValueOnce(new Error('signer down'));

      const result = await service.getMyProfile(ownerUser, {});

      // A signing outage costs the logo, not the boot call.
      expect(result.tenant?.logoUrl).toBeNull();
      expect(result.tenant?.companyName).toBe('Acme Services');
    });
  });

  describe('getMyProfile — owner', () => {
    it('returns the full owner profile: tenant, technicians, technicianCount, customers, jobs, jobCounts', async () => {
      const { listBuilders, membershipsHandler, tenantsHandler } = mockAdmin({
        technicians: { data: technicianListRows, error: null },
        jobsList: {
          data: [jobRow('j1', 'scheduled', '2026-06-21T00:00:00Z')],
          error: null,
        },
        jobCounts: {
          today: 2,
          upcoming: 3,
          overdue: 1,
          completed: 5,
          cancelled: 0,
          pending: 6,
        },
      });
      customersService.listCustomers.mockResolvedValue(emptyCustomersPage);
      customersService.countCustomers.mockResolvedValue(24);

      const result = await withPinnedClock('2026-12-01T00:00:00Z', () =>
        service.getMyProfile(ownerUser, {}),
      );

      expect(result.role).toBe(Role.COMPANY_ADMIN);
      expect(result.id).toBe('owner-uuid');
      expect(result.name).toBe('Ashish');
      // Human-readable per-tenant reference (SPEC-human-readable-ids).
      expect(result.employeeCode).toBe('EMP-001');
      expectCompany(result);
      expect(result.technicians[0].employeeCode).toBe('EMP-004');
      // The banner's plan facts map from the tenants columns (review
      // 2026-11-28: dropping the columns from the select or swapping the
      // mapping used to ship with every test green). access/daysLeft/
      // renewalDue are resolved from the same date and the server clock
      // (pinned above); the mocked row has no trial window, so trial is null.
      expect(result.subscription).toEqual({
        validUntil: '2027-01-31T00:00:00.000Z',
        planName: 'Growth',
        billingCycle: 'Monthly',
        autoRenews: false,
        access: 'active',
        daysLeft: 61,
        renewalDue: false,
        trial: null,
      });
      // The tenants select actually REQUESTS the trial columns: the fake
      // tenant row carries them regardless, so dropping them from the select
      // would otherwise ship with every test green (and, in production, the
      // welcome would report itself as already seen, or the trial vanish).
      const tenantSelect = tenantsHandler.select.mock.calls[0][0] as string;
      expect(tenantSelect).toContain('trial_ends_at');
      expect(tenantSelect).toContain('trial_welcome_seen_at');
      // Both membership selects (own row + roster) actually REQUEST the
      // column — reverting the select widening would otherwise stay suite-green.
      const memberSelects = membershipsHandler.select.mock.calls.map(
        (c: unknown[]) => c[0] as string,
      );
      expect(
        memberSelects.find((s) => s.startsWith('employee_code')),
      ).toContain('status');
      expect(memberSelects.find((s) => s.includes('user_skills'))).toContain(
        'employee_code',
      );
      // Own membership is read for THIS person in THIS company only.
      expect(membershipsHandler.ownEqs).toEqual([
        ['user_id', 'owner-uuid'],
        ['tenant_id', 'tenant-uuid'],
      ]);
      // The roster is the company's employees, removed members left out.
      const roster = membershipsHandler.reads.find((r) =>
        r.cols.includes('user_skills'),
      )!;
      expect(roster.filters).toEqual(
        expect.arrayContaining([
          ['eq', 'tenant_id', 'tenant-uuid'],
          ['eq', 'role', 'employee'],
          ['neq', 'status', 'removed'],
        ]),
      );
      expect(result.platformAdmin).toBe(false);
      expect(result.tenant).toEqual({
        id: 'tenant-uuid',
        companyName: 'Acme Services',
        gstin: null,
        address: '12 MG Road',
        stateCode: 'MH',
        upiVpa: null,
        // No logo uploaded: the field is present and null (the console falls
        // back to the Fenzit mark).
        logoUrl: null,
        // No business types picked yet: the list is present, and empty.
        businessTypes: [],
      });
      expectCompany(result);
      expect(result.technicianCount).toBe(1);
      // The customer total comes from customersService.countCustomers — the
      // embedded `customers` block is only one cursor-paginated page.
      expect(result.customerCount).toBe(24);
      expect(customersService.countCustomers).toHaveBeenCalledWith(
        'tenant-uuid',
      );
      expect(result.technicians[0].skills.sort()).toEqual(
        ['Plumbing', 'Electrical', 'Wiring'].sort(),
      );
      expect(result.technicians[0].skillIds.sort()).toEqual([
        'skill-1',
        'skill-2',
        'skill-3',
      ]);
      expect(result.customers).toBe(emptyCustomersPage);
      // 2026-09-30 — the owner branch carries the attendance mirror too (the
      // tenant flag gates the Home entry point). The mock's view read
      // resolves no row → the attendance-free default.
      expect(result.attendance).toEqual({
        attendanceEnabled: false,
        attendanceAccess: 'none',
        attendanceStartDate: null,
        onboardedAt: null,
        pendingLeaveRequests: 0,
      });
      // Story 3.9 — every profile job row now embeds technician + customer.
      // Mocks return no embed rows, so the fallbacks (id-only, null names) show.
      expect(result.jobs.data).toEqual([
        {
          id: 'j1',
          status: 'scheduled',
          technician: {
            id: 'tech-uuid',
            name: null,
            countryCode: '',
            phoneNumber: '',
            skills: [],
            avatarUrl: null,
          },
          customer: {
            id: 'cust-1',
            name: null,
            countryCode: '',
            phoneNumber: '',
            address: null,
            city: null,
          },
        },
      ]);
      // Story 3.7 — the profile's explicit select list must name completed_at;
      // omitting it silently drops the key through the `as JobRow[]` cast.
      expect(
        (listBuilders[0] as unknown as { selectCols: string }).selectCols,
      ).toContain('completed_at');
      expect(result.jobCounts).toEqual({
        today: 2,
        upcoming: 3,
        overdue: 1,
        completed: 5,
        cancelled: 0,
        pending: 6,
      });
    });

    it('24-5: requests every head read in one batch, before the own row resolves', async () => {
      // This change's whole effect is concurrency — the payload is identical,
      // so only dispatch timing can pin it. Hold the own-row read open and
      // assert its four siblings were already requested; a serial version
      // fails here (and would leave the pending promise unresolved).
      let releaseOwnRow!: () => void;
      const ownRowGate = new Promise<DbResult>((resolve) => {
        releaseOwnRow = () => resolve({ data: ownOwnerRow, error: null });
      });
      const { headReadStarts } = mockAdmin({ ownRow: ownRowGate });

      const pendingProfile = service.getMyProfile(ownerUser, {});
      await Promise.resolve();

      // Every head read has STARTED while the own row is still pending.
      // Building the four sibling builders is not enough to pass this: a
      // supabase-js request starts when its builder is awaited, so the
      // regression this guards — `await ownRowQuery` before the batch, for an
      // early guard — leaves the siblings unstarted and fails here.
      expect([...headReadStarts].sort()).toEqual([
        'memberships',
        'tenant_business_types',
        'tenants',
        'users',
      ]);
      // The reporting tree's transaction rides the same batch.
      expect(pgQuery).toHaveBeenCalled();

      releaseOwnRow();
      const result = await pendingProfile;
      expect(result.id).toBe('owner-uuid');
    });

    it('24-5/CAP-5: echoes the picked business types in display order', async () => {
      mockAdmin({
        // Deliberately out of order — the repo sorts on sort_order, and the
        // Edit Profile picker preselects from this array.
        businessTypes: {
          data: [
            {
              business_types: {
                id: 'bt-2',
                code: 'retail',
                label: 'Retail',
                sort_order: 2,
              },
            },
            {
              business_types: {
                id: 'bt-1',
                code: 'plumbing',
                label: 'Plumbing',
                sort_order: 1,
              },
            },
          ],
          error: null,
        },
      });

      const result = await service.getMyProfile(ownerUser, {});

      expect(result.tenant?.businessTypes).toEqual([
        { code: 'plumbing', label: 'Plumbing' },
        { code: 'retail', label: 'Retail' },
      ]);
    });

    it('carries the view-driven tenant attendance flag on the owner mirror', async () => {
      // The view computes attendance_enabled for owner rows too — the
      // production truth the Home entry tile gates on. access_state stays
      // whatever the view says ('none' — owners are never enrolled): the
      // branch is a pass-through, never a hardcode.
      mockAdmin({
        accessState: {
          data: {
            attendance_enabled: true,
            access_state: 'none',
            attendance_start_date: null,
            onboarded_at: null,
          },
          error: null,
        },
      });

      const result = await service.getMyProfile(ownerUser, {});

      expectCompany(result);
      expect(result.attendance).toEqual({
        attendanceEnabled: true,
        attendanceAccess: 'none',
        attendanceStartDate: null,
        onboardedAt: null,
        pendingLeaveRequests: 0,
      });
    });

    it('issues the six count queries with the Story 3.7 bucket predicates', async () => {
      const { countBuilders } = mockAdmin({
        jobCounts: {
          today: 1,
          upcoming: 2,
          overdue: 3,
          completed: 4,
          cancelled: 5,
          pending: 6,
        },
      });
      const range = getIstDayRange();

      const result = await service.getMyProfile(ownerUser, {});

      expectCompany(result);
      // Call order is fixed: today, upcoming, overdue, completed,
      // cancelled, pending (the owner-approvals queue).
      expect(result.jobCounts).toEqual({
        today: 1,
        upcoming: 2,
        overdue: 3,
        completed: 4,
        cancelled: 5,
        pending: 6,
      });
      expect(countBuilders).toHaveLength(6);

      const [today, upcoming, overdue, completed, cancelled, pending] =
        countBuilders;
      // today: scheduled_start within [start, end), action statuses only
      expect(today.gte).toHaveBeenCalledWith(
        'scheduled_start',
        range.start.toISOString(),
      );
      expect(today.lt).toHaveBeenCalledWith(
        'scheduled_start',
        range.end.toISOString(),
      );
      expect(today.in).toHaveBeenCalledWith('status', [
        JobStatus.SCHEDULED,
        JobStatus.IN_PROGRESS,
      ]);
      // upcoming: starts at start of tomorrow IST (= today's range.end), scheduled only
      expect(upcoming.gte).toHaveBeenCalledWith(
        'scheduled_start',
        range.end.toISOString(),
      );
      expect(upcoming.lt).not.toHaveBeenCalled();
      expect(upcoming.eq).toHaveBeenCalledWith('status', JobStatus.SCHEDULED);
      // overdue: before today's window, action statuses only
      expect(overdue.lt).toHaveBeenCalledWith(
        'scheduled_start',
        range.start.toISOString(),
      );
      expect(overdue.gte).not.toHaveBeenCalled();
      expect(overdue.in).toHaveBeenCalledWith('status', [
        JobStatus.SCHEDULED,
        JobStatus.IN_PROGRESS,
      ]);
      // completed / cancelled / pending: all-time totals, no day window
      expect(completed.eq).toHaveBeenCalledWith('status', JobStatus.COMPLETED);
      expect(cancelled.eq).toHaveBeenCalledWith('status', JobStatus.CANCELLED);
      expect(pending.eq).toHaveBeenCalledWith(
        'status',
        JobStatus.PENDING_APPROVAL,
      );
      // every bucket is tenant-wide and head:true count:'exact'
      for (const b of countBuilders) {
        expect(b.eq).toHaveBeenCalledWith('tenant_id', 'tenant-uuid');
        expect(b.technicianIdArg).toBeUndefined();
      }
    });

    it('includes not-yet-accepted (status: invited) technicians alongside active ones', async () => {
      const mixedStatusRows = [
        memberRow('tech-active', { name: 'Ravi', status: 'active' }),
        memberRow('tech-invited', {
          name: 'Newly Invited',
          status: 'invited',
          phoneNumber: '9222222222',
          createdAt: '2026-07-01T00:00:00Z',
          skills: [{ id: 'skill-1', name: 'AC Repair' }],
        }),
      ];
      mockAdmin({ technicians: { data: mixedStatusRows, error: null } });
      customersService.listCustomers.mockResolvedValue(emptyCustomersPage);

      const result = await service.getMyProfile(ownerUser, {});

      expectCompany(result);
      expect(result.technicianCount).toBe(2);
      expect(result.technicians.map((t) => t.status)).toEqual([
        'active',
        'invited',
      ]);
      expect(result.technicians[1].id).toBe('tech-invited');
    });

    it("passes the request user's tenantId into customersService.listCustomers", async () => {
      // The company comes from the request user (the guard reads it from the
      // database, or from X-Company-Id for a platform admin) — never a claim.
      mockAdmin({});

      await service.getMyProfile(ownerUser, {});

      expect(customersService.listCustomers).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-uuid' }),
        expect.anything(),
      );
    });

    it('forwards customersCursor to customersService.listCustomers', async () => {
      mockAdmin({});

      await service.getMyProfile(ownerUser, { customersCursor: 'abc' });

      expect(customersService.listCustomers).toHaveBeenCalledWith(
        expect.anything(),
        { cursor: 'abc' },
      );
    });

    it('does not scope jobs or job counts to any single technician', async () => {
      const { countBuilders, listBuilders } = mockAdmin({});

      await service.getMyProfile(ownerUser, {});

      for (const b of listBuilders) {
        expect(b.eq).not.toHaveBeenCalledWith(
          'technician_id',
          expect.anything(),
        );
      }
      for (const b of countBuilders) {
        expect(b.technicianIdArg).toBeUndefined();
      }
    });

    it('applies a valid jobsCursor as a keyset filter on the jobs list query', async () => {
      const { listBuilders } = mockAdmin({});
      const cursor = encodeCursor(
        '11111111-1111-4111-8111-111111111111',
        '2026-06-21T00:00:00.000Z',
        'profile-jobs',
      );

      await service.getMyProfile(ownerUser, { jobsCursor: cursor });

      expect(listBuilders[0].or).toHaveBeenCalledWith(
        'created_at.lt.2026-06-21T00:00:00.000Z,' +
          'and(created_at.eq.2026-06-21T00:00:00.000Z,' +
          'id.lt.11111111-1111-4111-8111-111111111111)',
      );
    });

    it('throws 400 on a malformed jobsCursor', async () => {
      mockAdmin({});

      await expect(
        service.getMyProfile(ownerUser, { jobsCursor: 'not-a-valid-cursor' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('returns a minimal profile pre-onboarding (no company) without touching tenant/technicians/jobs/customers', async () => {
      const { from } = mockAdmin({});
      // A person with no company: role and tenant are null on the request user.
      const noCompany: RequestUser = {
        ...ownerUser,
        tenantId: null,
        role: null,
      };

      const result = await service.getMyProfile(noCompany, {});

      expect(result.role).toBeNull();
      expect(result.employeeCode).toBeNull();
      expect(result.tenant).toBeNull();
      // 24-5: no company means no tree — the team block is empty, never absent.
      expect(result.team).toEqual({
        managerId: null,
        managerName: null,
        chain: [],
        headcount: 0,
        directReports: 0,
        members: [],
      });
      expect(pgQuery).not.toHaveBeenCalled();
      expectCompany(result);
      expect(result.technicians).toEqual([]);
      expect(result.technicianCount).toBe(0);
      expect(result.customerCount).toBe(0);
      expect(result.customers).toEqual({
        data: [],
        nextCursor: null,
        hasMore: false,
      });
      expect(result.jobs).toEqual({
        data: [],
        nextCursor: null,
        hasMore: false,
      });
      expect(result.jobCounts).toEqual({
        today: 0,
        upcoming: 0,
        overdue: 0,
        completed: 0,
        cancelled: 0,
        pending: 0,
      });
      // No tenant → no view row → the attendance-free default (the shape
      // stays present so the FE gate reads one stable field).
      expect(result.attendance).toEqual({
        attendanceEnabled: false,
        attendanceAccess: 'none',
        attendanceStartDate: null,
        onboardedAt: null,
        pendingLeaveRequests: 0,
      });
      // only the own-profile lookup should have run (no membership to read)
      expect(from).toHaveBeenCalledTimes(1);
      expect(from).toHaveBeenCalledWith('users');
      expect(customersService.listCustomers).not.toHaveBeenCalled();
      expect(customersService.countCustomers).not.toHaveBeenCalled();
    });

    it('throws 500 when the own-profile fetch errors', async () => {
      mockAdmin({ ownRow: { data: null, error: { code: '08006' } } });

      await expect(service.getMyProfile(ownerUser, {})).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    it('throws 500 when the tenant fetch errors', async () => {
      mockAdmin({ tenant: { data: null, error: { code: '08006' } } });

      await expect(service.getMyProfile(ownerUser, {})).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    it('throws 500 when the tenant business-types read errors', async () => {
      // loadTenantBusinessTypes throws on a PostgREST error, unlike its
      // {data, error} siblings. The batch's .catch must shape that into the
      // same house 500 — a raw error would reach the global filter instead.
      mockAdmin({
        businessTypes: { data: null, error: { code: '08006' } },
      });

      await expect(service.getMyProfile(ownerUser, {})).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    it('throws 500 when the technician list query errors', async () => {
      mockAdmin({ technicians: { data: null, error: { code: '08006' } } });

      await expect(service.getMyProfile(ownerUser, {})).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    it('throws 500 when the jobs list query errors', async () => {
      mockAdmin({ jobsList: { data: null, error: { code: '08006' } } });

      await expect(service.getMyProfile(ownerUser, {})).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    it('throws 500 when a job counts query errors', async () => {
      mockAdmin({ jobCounts: { error: { code: '08006' } } });

      await expect(service.getMyProfile(ownerUser, {})).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    // Sixth parallel fetch — the customer total. Pinned at the profile level
    // (not just inside CustomersService) so a future `.catch(() => 0)` cannot
    // silently downgrade this failure while every sibling still 500s.
    it('throws 500 when the customer-count query errors', async () => {
      mockAdmin({});
      customersService.countCustomers.mockRejectedValueOnce(
        new InternalServerErrorException({
          error_code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to count customers',
        }),
      );

      await expect(service.getMyProfile(ownerUser, {})).rejects.toThrow(
        InternalServerErrorException,
      );
    });
  });

  describe('getMyProfile — isOwner (story 28-2)', () => {
    it('carries the owner flag from the request user (read from the database per request)', async () => {
      mockAdmin({});
      customersService.listCustomers.mockResolvedValue(emptyCustomersPage);
      customersService.countCustomers.mockResolvedValue(0);

      const result = await withPinnedClock('2026-12-01T00:00:00Z', () =>
        service.getMyProfile({ ...ownerUser, isOwner: true }, {}),
      );

      expect(result.isOwner).toBe(true);
    });

    it('reads a missing flag as false, never undefined', async () => {
      mockAdmin({});
      customersService.listCustomers.mockResolvedValue(emptyCustomersPage);
      customersService.countCustomers.mockResolvedValue(0);

      const result = await withPinnedClock('2026-12-01T00:00:00Z', () =>
        service.getMyProfile(ownerUser, {}),
      );

      expect(result.isOwner).toBe(false);
    });
  });

  describe('getMyProfile — technician', () => {
    it('returns the technician profile: own skills, own jobs, own jobCounts', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
        ownSkills: { data: ownSkillsRows, error: null },
        jobsList: {
          data: [jobRow('j2', 'in_progress', '2026-06-21T00:00:00Z')],
          error: null,
        },
        jobCounts: {
          today: 1,
          upcoming: 2,
          overdue: 0,
          completed: 0,
          cancelled: 0,
          pending: 0,
        },
        // 15-7: the access view rides the same profile response.
        accessState: {
          data: {
            attendance_enabled: true,
            access_state: 'active',
            attendance_start_date: '2026-09-01',
            onboarded_at: '2026-09-01T05:30:00+00:00',
          },
          error: null,
        },
      });

      const result = await service.getMyProfile(technicianUser, {});

      expect(result.role).toBe(Role.EMPLOYEE);
      if (result.role !== Role.EMPLOYEE)
        throw new Error('expected technician shape');
      // Story 28-2: an employee is never the owner; the flag is always present.
      expect(result.isOwner).toBe(false);
      // AD-17: first load carries the same access facts me/access serves.
      expect(result.attendance).toEqual({
        attendanceEnabled: true,
        attendanceAccess: 'active',
        attendanceStartDate: '2026-09-01',
        onboardedAt: '2026-09-01T05:30:00+00:00',
        pendingLeaveRequests: 0,
      });
      expect(result.skills.sort()).toEqual(
        ['AC Repair', 'Pest Control'].sort(),
      );
      expect(result.jobs.data).toEqual([
        {
          id: 'j2',
          status: 'in_progress',
          technician: {
            id: 'tech-uuid',
            name: null,
            countryCode: '',
            phoneNumber: '',
            skills: [],
            avatarUrl: null,
          },
          customer: {
            id: 'cust-1',
            name: null,
            countryCode: '',
            phoneNumber: '',
            address: null,
            city: null,
          },
        },
      ]);
      expect(result.jobCounts).toEqual({
        today: 1,
        upcoming: 2,
        overdue: 0,
        completed: 0,
        cancelled: 0,
        pending: 0,
      });
    });

    it('carries the resolved app-module map, with create_jobs driving the legacy field', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
        appModules: {
          data: [
            { module_key: 'payslips', enabled: false },
            { module_key: 'create_jobs', enabled: true },
          ],
          error: null,
        },
      });

      const result = await service.getMyProfile(technicianUser, {});
      if (result.role !== Role.EMPLOYEE)
        throw new Error('expected technician shape');
      expect(result.appModules.payslips).toBe(false);
      expect(result.appModules.create_jobs).toBe(true);
      // The pre-visibility field still answers for an older app build.
      expect(result.canCreateJobs).toBe(true);
      // An untouched key keeps its catalog default.
      expect(result.appModules.apply_leave).toBe(true);
    });

    it('a failed module read falls back to the catalog defaults, never a 500 profile', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
        appModules: { data: null, error: { message: 'view unavailable' } },
      });

      const result = await service.getMyProfile(technicianUser, {});
      if (result.role !== Role.EMPLOYEE)
        throw new Error('expected technician shape');
      expect(result.appModules.payslips).toBe(true);
      expect(result.appModules.create_jobs).toBe(false);
      expect(result.canCreateJobs).toBe(false);
    });

    it('24-5: carries the caller\'s own reporting tree — the "you have a team" gate', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
      });
      pgQuery.mockImplementation((sql: string) => {
        if (sql.includes('select u.node_id')) {
          return Promise.resolve({
            rows: [
              {
                node_id: 'tech-uuid',
                ancestor_id: 'manager-uuid',
                depth: 1,
                name: 'Priya',
              },
            ],
          });
        }
        if (sql.includes('select d.root_id')) {
          return Promise.resolve({
            rows: [
              {
                root_id: 'tech-uuid',
                node_id: 'emp-2',
                depth: 1,
                disabled: false,
              },
              {
                root_id: 'tech-uuid',
                node_id: 'emp-3',
                depth: 2,
                disabled: false,
              },
            ],
          });
        }
        return Promise.resolve({ rows: [] });
      });

      const result = await service.getMyProfile(technicianUser, {});

      // The app shows the team surfaces only when this says the person has
      // reports; it never reads /members (owner-only) to find out.
      expect(result.team).toEqual({
        managerId: 'manager-uuid',
        managerName: 'Priya',
        chain: [{ userId: 'manager-uuid', name: 'Priya' }],
        headcount: 2,
        directReports: 1,
        // The directory walk answers empty in this stub — members is never
        // absent, even when the second read has nothing to show.
        members: [],
      });
    });

    it('24-5: a tree read failure still answers the profile, with an empty team', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
      });
      pgQuery.mockRejectedValue(new Error('pooler timeout'));

      const result = await service.getMyProfile(technicianUser, {});

      expect(result.team).toEqual({
        managerId: null,
        managerName: null,
        chain: [],
        headcount: 0,
        directReports: 0,
        members: [],
      });
    });

    it('24-5b: team.members lists the actionable subtree with photo links, name-ordered', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
      });
      presignSpy.mockClear();
      pgQuery.mockImplementation((sql: string) => {
        if (sql.includes('select u.node_id')) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('select d.root_id')) {
          return Promise.resolve({
            rows: [
              {
                root_id: 'tech-uuid',
                node_id: 'u-1',
                depth: 1,
                disabled: false,
              },
            ],
          });
        }
        if (sql.includes('m.employee_code')) {
          return Promise.resolve({
            rows: [
              {
                user_id: 'u-2',
                name: 'Zara',
                employee_code: 'EMP-002',
                status: 'deactivated',
                avatar_key: 'avatars/u-2.jpg',
              },
              {
                user_id: 'u-1',
                name: 'Anil',
                employee_code: 'EMP-001',
                status: 'active',
                avatar_key: null,
              },
            ],
          });
        }
        return Promise.resolve({ rows: [] });
      });

      const result = await service.getMyProfile(technicianUser, {});

      // Name then id: two boots of the same tree read identically. `status`
      // rides along so a picker offers active people only.
      expect(result.team.members).toEqual([
        {
          userId: 'u-1',
          name: 'Anil',
          employeeCode: 'EMP-001',
          status: 'active',
          avatarUrl: null,
        },
        {
          userId: 'u-2',
          name: 'Zara',
          employeeCode: 'EMP-002',
          status: 'deactivated',
          avatarUrl: 'https://signed.example/avatars/u-2.jpg',
        },
      ]);
      expect(presignSpy).toHaveBeenCalledWith(
        'avatars/u-2.jpg',
        expect.any(Number),
      );
    });

    it('24-5b: headcount counts the roster’s shape; members lists what the caller can act for', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
      });
      pgQuery.mockImplementation((sql: string) => {
        // Two reports hang below the caller, but one of them sits under a
        // disabled member: the hierarchy counts them, the scope prunes them.
        if (sql.includes('select d.root_id')) {
          return Promise.resolve({
            rows: [
              {
                root_id: 'tech-uuid',
                node_id: 'u-1',
                depth: 1,
                disabled: false,
              },
              {
                root_id: 'tech-uuid',
                node_id: 'u-2',
                depth: 2,
                disabled: false,
              },
            ],
          });
        }
        if (sql.includes('m.employee_code')) {
          return Promise.resolve({
            rows: [
              {
                user_id: 'u-1',
                name: 'Anil',
                employee_code: 'EMP-001',
                status: 'active',
                avatar_key: null,
              },
            ],
          });
        }
        return Promise.resolve({ rows: [] });
      });

      const result = await service.getMyProfile(technicianUser, {});

      expect(result.team.headcount).toBe(2);
      expect(result.team.members.map((m) => m.userId)).toEqual(['u-1']);
    });

    it('24-5b: a company admin gets no directory — the roster is GET /members', async () => {
      mockAdmin({});
      // The hierarchy walk's own two reads answer as one mock: the assertion
      // below is that the DIRECTORY query is never issued for an admin.
      pgQuery.mockImplementation((sql: string) => {
        if (sql.includes('select d.root_id')) {
          return Promise.resolve({
            rows: [
              {
                root_id: 'owner-uuid',
                node_id: 'u-1',
                depth: 1,
                disabled: false,
              },
            ],
          });
        }
        return Promise.resolve({ rows: [] });
      });

      const result = await service.getMyProfile(ownerUser, {});

      expect(result.team.headcount).toBe(1);
      expect(result.team.members).toEqual([]);
      expect(
        pgQuery.mock.calls.some((call: unknown[]) =>
          String(call[0]).includes('m.employee_code'),
        ),
      ).toBe(false);
    });

    it('24-5b: a failed directory read keeps the hierarchy and answers the profile', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
      });
      pgQuery.mockImplementation((sql: string) => {
        if (sql.includes('select d.root_id')) {
          return Promise.resolve({
            rows: [
              {
                root_id: 'tech-uuid',
                node_id: 'u-1',
                depth: 1,
                disabled: false,
              },
            ],
          });
        }
        if (sql.includes('m.employee_code')) {
          return Promise.reject(new Error('pooler timeout'));
        }
        return Promise.resolve({ rows: [] });
      });

      const result = await service.getMyProfile(technicianUser, {});

      expect(result.team.headcount).toBe(1);
      expect(result.team.members).toEqual([]);
    });

    it('profile jobs select carries the skill/template embeds (Story 4.5)', async () => {
      const { listBuilders } = mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
      });

      await service.getMyProfile(technicianUser, {});

      const cols = (listBuilders[0] as unknown as { selectCols: string })
        .selectCols;
      expect(cols).toContain('skills(id, name)');
      expect(cols).toContain('workflow_templates(version, steps)');
    });

    it('profile job rows carry the widened Story 4.5 fields through the toResponse passthrough', async () => {
      // toResponse is stubbed minimally elsewhere in this spec (the real
      // mapping is covered in jobs.service.spec); here it returns the widened
      // JobResponse shape so the pin is on THIS endpoint's wiring — the
      // embedProfileJobs spread must not trim skill/workflowTemplate/
      // currentStepIndex off the profile path.
      jobsService.toResponse.mockImplementation(
        (row: { id: string; current_step?: string | null }) => ({
          id: row.id,
          skill: { id: 'skill-uuid-1', name: 'Plumbing' },
          workflowTemplate: { version: 1, steps: [] },
          currentStepIndex: row.current_step ? 0 : null,
        }),
      );
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
        jobsList: {
          data: [jobRow('j2', 'in_progress', '2026-06-21T00:00:00Z')],
          error: null,
        },
      });

      const result = await service.getMyProfile(technicianUser, {});

      if (result.role !== Role.EMPLOYEE)
        throw new Error('expected technician shape');
      const job = result.jobs.data[0];
      expect(job.skill).toEqual({ id: 'skill-uuid-1', name: 'Plumbing' });
      expect(job.workflowTemplate).toEqual({ version: 1, steps: [] });
      // current_step is null on the fixture row → null index.
      expect(job.currentStepIndex).toBeNull();
      // The Story 3.9 technician/customer embeds still ride the same row.
      expect(job.technician.id).toBe('tech-uuid');
      expect(job.customer.id).toBe('cust-1');
    });

    it('scopes both the jobs list and job counts to the caller only', async () => {
      const { countBuilders, listBuilders } = mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
      });

      await service.getMyProfile(technicianUser, {});

      expect(listBuilders[0].eq).toHaveBeenCalledWith(
        'technician_id',
        'tech-uuid',
      );
      for (const b of countBuilders) {
        expect(b.technicianIdArg).toBe('tech-uuid');
      }
    });

    it('never queries technicians or customers for a technician caller', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
      });

      await service.getMyProfile(technicianUser, {});

      expect(customersService.listCustomers).not.toHaveBeenCalled();
    });

    it('returns the minimal company-wide shape (role null) for an employee who lost their company', async () => {
      mockAdmin({ ownRow: { data: ownTechnicianRow, error: null } });
      // A removed employee (or a never-invited person) has no active company.
      const removed: RequestUser = {
        ...technicianUser,
        tenantId: null,
        role: null,
      };

      const result = await service.getMyProfile(removed, {});

      expect(result.tenant).toBeNull();
      // Never the employee shape without an active membership.
      expect(result.role).toBeNull();
      expectCompany(result);
      expect(result.technicians).toEqual([]);
      expect(result.jobs).toEqual({
        data: [],
        nextCursor: null,
        hasMore: false,
      });
    });

    it('throws 500 when the own-skills query errors', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
        ownSkills: { data: null, error: { code: '08006' } },
      });

      await expect(service.getMyProfile(technicianUser, {})).rejects.toThrow(
        InternalServerErrorException,
      );
    });
  });

  describe('getMyProfile — viewer, platform admin and membership reads', () => {
    const viewerUser: RequestUser = {
      ...ownerUser,
      userId: 'viewer-uuid',
      role: Role.VIEWER,
    };
    const platformAdminUser: RequestUser = {
      ...ownerUser,
      userId: 'staff-uuid',
      role: Role.PLATFORM_ADMIN,
      platformAdmin: true,
    };

    it('serves a viewer the company-wide shape with their own membership code', async () => {
      const { membershipsHandler } = mockAdmin({
        ownRow: {
          data: { ...ownOwnerRow, id: 'viewer-uuid', name: 'Vina' },
          error: null,
        },
        ownMembership: {
          data: { employee_code: 'EMP-009', status: 'active' },
          error: null,
        },
        technicians: { data: technicianListRows, error: null },
      });

      const result = await service.getMyProfile(viewerUser, {});

      expect(result.role).toBe(Role.VIEWER);
      expectCompany(result);
      expect(result.employeeCode).toBe('EMP-009');
      expect(result.tenant?.id).toBe('tenant-uuid');
      expect(result.technicianCount).toBe(1);
      expect(membershipsHandler.ownEqs).toContainEqual([
        'user_id',
        'viewer-uuid',
      ]);
    });

    it('24-5b: a viewer with reports gets the same directory an employee does', async () => {
      // The role test admits a viewer — a viewer may be a manager (D13).
      mockAdmin({
        ownRow: {
          data: { ...ownOwnerRow, id: 'viewer-uuid', name: 'Vina' },
          error: null,
        },
        ownMembership: {
          data: { employee_code: 'EMP-009', status: 'active' },
          error: null,
        },
      });
      pgQuery.mockImplementation((sql: string) => {
        if (sql.includes('select u.node_id'))
          return Promise.resolve({ rows: [] });
        if (sql.includes('select d.root_id')) {
          return Promise.resolve({
            rows: [
              {
                root_id: 'viewer-uuid',
                node_id: 'u-1',
                depth: 1,
                disabled: false,
              },
            ],
          });
        }
        if (sql.includes('m.employee_code')) {
          return Promise.resolve({
            rows: [
              {
                user_id: 'u-1',
                name: 'Anil',
                employee_code: 'EMP-001',
                status: 'active',
                avatar_key: null,
              },
            ],
          });
        }
        return Promise.resolve({ rows: [] });
      });

      const result = await service.getMyProfile(viewerUser, {});

      expect(result.team.members.map((m) => m.userId)).toEqual(['u-1']);
    });

    it('serves a platform admin acting on a company: company data, platformAdmin true, no membership read', async () => {
      const { membershipsHandler } = mockAdmin({
        ownRow: {
          data: { ...ownOwnerRow, id: 'staff-uuid', name: 'Fenzit Staff' },
          error: null,
        },
      });

      const result = await withPinnedClock('2026-12-01T00:00:00Z', () =>
        service.getMyProfile(platformAdminUser, {}),
      );

      expect(result.role).toBe(Role.PLATFORM_ADMIN);
      expect(result.platformAdmin).toBe(true);
      expect(result.tenant?.id).toBe('tenant-uuid');
      // The plan facts come from the company's tenant row, not the admin's
      // (non-)membership. Platform admins never get the owner-only trial
      // block, even inside the window.
      expect(result.subscription).toEqual({
        validUntil: '2027-01-31T00:00:00.000Z',
        planName: 'Growth',
        billingCycle: 'Monthly',
        autoRenews: false,
        access: 'active',
        daysLeft: 61,
        renewalDue: false,
        trial: null,
      });
      // Fenzit staff have no membership, so no employee code or status of
      // their own — and nothing is read to look for one.
      expect(result.employeeCode).toBeNull();
      expect(membershipsHandler.ownEqs).toEqual([]);
      expect(customersService.listCustomers).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'tenant-uuid' }),
        expect.anything(),
      );
    });

    it('serves a platform admin who named no company a minimal profile (role platform_admin, no tenant)', async () => {
      const { from } = mockAdmin({});
      const noCompany: RequestUser = { ...platformAdminUser, tenantId: null };

      const result = await service.getMyProfile(noCompany, {});

      expect(result.role).toBe(Role.PLATFORM_ADMIN);
      expect(result.platformAdmin).toBe(true);
      expect(result.tenant).toBeNull();
      // No company → no plan facts of its own; the documented defaults ride
      // out (the FE defaults match, so an older backend never blanks the
      // banner). With no date there is nothing to count down or renew, so
      // access reads active and daysLeft stays null (the guard, not this
      // field, is what refuses owner writes).
      expect(result.subscription).toEqual({
        validUntil: null,
        planName: 'Enterprise',
        billingCycle: 'Annual',
        autoRenews: true,
        access: 'active',
        daysLeft: null,
        renewalDue: false,
        trial: null,
      });
      expectCompany(result);
      expect(result.technicians).toEqual([]);
      expect(from).toHaveBeenCalledTimes(1); // own identity row only
      expect(customersService.listCustomers).not.toHaveBeenCalled();
    });

    it('reports the employee code and membership status from the membership, not the users row', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: {
          data: { employee_code: 'EMP-004', status: 'invited' },
          error: null,
        },
      });

      const result = await service.getMyProfile(technicianUser, {});

      expect(result.employeeCode).toBe('EMP-004');
      expect(result.status).toBe('invited');
      expect(result.platformAdmin).toBe(false);
    });

    it('reports a null code and a null status when no membership row is found (no access, not active)', async () => {
      mockAdmin({
        ownMembership: { data: null, error: null },
      });

      const result = await service.getMyProfile(ownerUser, {});

      expect(result.employeeCode).toBeNull();
      expect(result.status).toBeNull();
    });

    it('throws 500 when the own-membership read errors', async () => {
      mockAdmin({
        ownMembership: { data: null, error: { code: '08006' } },
      });

      await expect(service.getMyProfile(ownerUser, {})).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    it('throws 500 when the roster read (member reader) errors', async () => {
      mockAdmin({ technicians: { data: null, error: { code: '08006' } } });

      await expect(service.getMyProfile(viewerUser, {})).rejects.toThrow(
        InternalServerErrorException,
      );
    });
  });

  describe('getMyProfile — jobs embed + today scope (Story 3.9)', () => {
    const range = getIstDayRange();

    it('embeds technician and customer summaries on every owner job row, resolved with batched queries', async () => {
      const { membershipsHandler, skillsHandler, customersHandler } = mockAdmin(
        {
          jobsList: {
            data: [
              jobRow('j1', 'scheduled', '2026-06-21T04:00:00Z'),
              jobRow('j2', 'in_progress', '2026-06-21T07:00:00Z'),
            ],
            error: null,
          },
          batchUsers: {
            data: [
              memberRow('tech-uuid', {
                name: 'Ravi',
                countryCode: '+91',
                phoneNumber: '9111111111',
              }),
            ],
            error: null,
          },
          batchSkills: {
            data: [
              { user_id: 'tech-uuid', skills: { name: 'Plumbing' } },
              { user_id: 'tech-uuid', skills: [{ name: 'Electrical' }] },
            ],
            error: null,
          },
          batchCustomers: {
            data: [
              {
                id: 'cust-1',
                name: 'Sharma Residency',
                country_code: '+91',
                phone_number: '9333333333',
                address: '12 MG Road',
                city: 'Pune',
              },
            ],
            error: null,
          },
        },
      );

      const result = await service.getMyProfile(ownerUser, {});

      expectCompany(result);
      expect(result.jobs.data).toHaveLength(2);
      for (const row of result.jobs.data) {
        expect(row.technician).toEqual({
          id: 'tech-uuid',
          name: 'Ravi',
          countryCode: '+91',
          phoneNumber: '9111111111',
          skills: ['Plumbing', 'Electrical'],
          avatarUrl: null,
        });
        expect(row.customer).toEqual({
          id: 'cust-1',
          name: 'Sharma Residency',
          countryCode: '+91',
          phoneNumber: '9333333333',
          address: '12 MG Road',
          city: 'Pune',
        });
      }

      // Batched: the page's distinct ids resolved with ONE in-filtered query
      // per table (+ one for skills), never one query per row.
      const selectCols = (m: jest.Mock): string[] =>
        m.mock.calls.map((c: unknown[]) => c[0] as string);
      expect(selectCols(skillsHandler.select)).toContain(
        'user_id, skills!inner(name)',
      );
      expect(selectCols(customersHandler.select)).toContain(
        'id, name, country_code, phone_number, address, city',
      );
      // The names come from the company-member reader: ONE read for the
      // page's distinct technician ids, never one query per row. The
      // reader selects memberships with the named users embed (the
      // identity cols ride the embed).
      const embedReads = membershipsHandler.reads.filter(
        (r) => !r.cols.includes('user_skills'),
      );
      expect(embedReads).toHaveLength(1);
      expect(embedReads[0].cols).toContain(
        'users!memberships_user_id_fkey(name, email, country_code, phone_number',
      );
      // Every plain-columns select returns its own in() builder; collect the
      // ones that were actually driven by the batched embed fetch.
      const inCalls = (handlerSelect: jest.Mock): unknown[][] =>
        handlerSelect.mock.results
          .map((r): jest.Mock | undefined => (r.value as { in?: jest.Mock }).in)
          .filter((m): m is jest.Mock => Boolean(m))
          .flatMap((m) => m.mock.calls as unknown[][]);
      expect(embedReads[0].filters).toContainEqual([
        'in',
        'user_id',
        ['tech-uuid'],
      ]);
      expect(inCalls(skillsHandler.select)).toContainEqual([
        'user_id',
        ['tech-uuid'],
      ]);
      expect(customersHandler.inIds).toHaveBeenCalledWith('id', ['cust-1']);
      // Company filter on every batched fetch — createAdmin() bypasses RLS, so
      // this app-layer eq is the only cross-tenant guard on these reads.
      // (The skills fetch carries none: global skills are tenant-free since
      // Story 4.2, and the techIds come from this company's own job rows.)
      // History view: a removed employee's name still shows on old jobs.
      expect(embedReads[0].filters).toContainEqual([
        'eq',
        'tenant_id',
        'tenant-uuid',
      ]);
      expect(embedReads[0].filters).not.toContainEqual([
        'neq',
        'status',
        'removed',
      ]);
      expect(customersHandler.eqTenant).toHaveBeenCalledWith(
        'tenant_id',
        'tenant-uuid',
      );
    });

    it('embeds the technician summary on technician-branch job rows too', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
        jobsList: {
          data: [jobRow('j2', 'scheduled', '2026-06-21T04:00:00Z')],
          error: null,
        },
        batchUsers: {
          data: [
            memberRow('tech-uuid', {
              name: 'Ravi',
              countryCode: '+91',
              phoneNumber: '9111111111',
            }),
          ],
          error: null,
        },
      });

      const result = await service.getMyProfile(technicianUser, {});

      if (result.role !== Role.EMPLOYEE)
        throw new Error('expected technician shape');
      expect(result.jobs.data[0].technician).toEqual({
        id: 'tech-uuid',
        name: 'Ravi',
        countryCode: '+91',
        phoneNumber: '9111111111',
        skills: [],
        avatarUrl: null,
      });
      expect(result.jobs.data[0].customer.id).toBe('cust-1');
    });

    it('keeps the technician embed present (id-only fallback) when the users row is missing', async () => {
      // technician_id is NOT NULL, so a missing users row is a data anomaly —
      // the key must still be present so clients never see an unassigned job.
      mockAdmin({
        jobsList: {
          data: [jobRow('j1', 'scheduled', '2026-06-21T04:00:00Z')],
          error: null,
        },
      });

      const result = await service.getMyProfile(ownerUser, {});

      expectCompany(result);
      expect(result.jobs.data[0].technician).toEqual({
        id: 'tech-uuid',
        name: null,
        countryCode: '',
        phoneNumber: '',
        skills: [],
        avatarUrl: null,
      });
    });

    it('gives a job row its technician a link to their photo', async () => {
      mockAdmin({
        jobsList: {
          data: [jobRow('j1', 'scheduled', '2026-06-21T04:00:00Z')],
          error: null,
        },
        batchUsers: {
          data: [
            memberRow('tech-uuid', {
              name: 'Ravi',
              countryCode: '+91',
              phoneNumber: '9111111111',
              avatarKey: 'avatars/tech-uuid/p.jpg',
            }),
          ],
          error: null,
        },
      });

      const result = await service.getMyProfile(ownerUser, {});

      expectCompany(result);
      expect(result.jobs.data[0].technician.avatarUrl).toBe(
        'https://signed.example/avatars/tech-uuid/p.jpg',
      );
    });

    it('keeps the customer embed present (id-only fallback) when the customers row is missing', async () => {
      // customer_id is NOT NULL too, so a missing customers row is equally a
      // data anomaly (e.g. mid-page deletion) — same id-only fallback rule.
      mockAdmin({
        jobsList: {
          data: [jobRow('j1', 'scheduled', '2026-06-21T04:00:00Z')],
          error: null,
        },
      });

      const result = await service.getMyProfile(ownerUser, {});

      expectCompany(result);
      expect(result.jobs.data[0].customer).toEqual({
        id: 'cust-1',
        name: null,
        countryCode: '',
        phoneNumber: '',
        address: null,
        city: null,
      });
    });

    it('throws 500 when a batched embed query errors', async () => {
      mockAdmin({
        jobsList: {
          data: [jobRow('j1', 'scheduled', '2026-06-21T04:00:00Z')],
          error: null,
        },
        batchCustomers: { data: null, error: { code: '08006' } },
      });

      await expect(service.getMyProfile(ownerUser, {})).rejects.toThrow(
        InternalServerErrorException,
      );
    });

    it('skips the batched embed queries entirely for an empty jobs page', async () => {
      const { membershipsHandler, skillsHandler, customersHandler } = mockAdmin(
        {},
      );

      const result = await service.getMyProfile(ownerUser, {});

      expectCompany(result);
      expect(result.jobs.data).toHaveLength(0);
      // The customers table is only ever touched by the embed assembly, so
      // zero select calls proves the empty-page guard fired.
      expect(customersHandler.select).not.toHaveBeenCalled();
      // And the users/skills batched branches never ran either (their select
      // column lists are distinct from the own-profile/technician-list ones).
      expect(
        membershipsHandler.reads.filter((r) => !r.cols.includes('user_skills')),
      ).toHaveLength(0);
      expect(skillsHandler.select).not.toHaveBeenCalledWith(
        'user_id, skills!inner(name)',
      );
    });

    it('combines jobsScope=today with the technician branch (day window ORed with in_progress + own-jobs filter + embeds)', async () => {
      const { listBuilders } = mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
        jobsList: {
          data: [jobRow('j1', 'scheduled', '2026-06-21T04:00:00Z')],
          error: null,
        },
        batchUsers: {
          data: [
            memberRow('tech-uuid', {
              name: 'Ravi',
              countryCode: '+91',
              phoneNumber: '9111111111',
            }),
          ],
          error: null,
        },
      });

      const result = await service.getMyProfile(technicianUser, {
        jobsScope: 'today',
      });

      const list = listBuilders[0];
      expect(list.eq).toHaveBeenCalledWith('technician_id', 'tech-uuid');
      // Same OR branch as GET /jobs?scope=today — an active job must not
      // vanish from the profile's Today page when its slot crosses midnight.
      expect(list.or).toHaveBeenCalledWith(
        expect.stringMatching(
          /^and\(scheduled_start\.gte\..+,scheduled_start\.lt\..+\),status\.eq\.in_progress$/,
        ),
      );
      expect(list.order).toHaveBeenCalledWith('scheduled_start', {
        ascending: true,
      });
      if (result.role !== Role.EMPLOYEE)
        throw new Error('expected technician shape');
      expect(result.jobs.data[0].technician.name).toBe('Ravi');
      expect(result.jobs.data[0].customer.id).toBe('cust-1');
    });

    it('treats explicit jobsScope=all exactly like the omitted default (no day window, created_at DESC)', async () => {
      const { listBuilders } = mockAdmin({});

      await service.getMyProfile(ownerUser, { jobsScope: 'all' });

      const list = listBuilders[0];
      expect(list.gte).not.toHaveBeenCalled();
      expect(list.lt).not.toHaveBeenCalled();
      expect(list.order).toHaveBeenCalledWith('created_at', {
        ascending: false,
      });
      expect(list.order).toHaveBeenCalledWith('id', { ascending: false });
      expect(list.eq).not.toHaveBeenCalledWith('status', expect.anything());
    });

    it('returns hasMore=false with a null nextCursor when the today page is short', async () => {
      mockAdmin({
        jobsList: {
          data: [jobRow('j1', 'scheduled', '2026-06-21T04:00:00Z')],
          error: null,
        },
      });

      const result = await service.getMyProfile(ownerUser, {
        jobsScope: 'today',
      });

      expectCompany(result);
      expect(result.jobs.hasMore).toBe(false);
      expect(result.jobs.nextCursor).toBeNull();
    });

    it("jobsScope='today' adds the IST day window on scheduled_start and sorts ASC, and leaves out pending and rejected jobs", async () => {
      const { listBuilders } = mockAdmin({});

      await service.getMyProfile(ownerUser, { jobsScope: 'today' });

      const list = listBuilders[0];
      // Owners keep the pure day-window view — no in_progress OR branch.
      expect(list.or).not.toHaveBeenCalled();
      expect(list.gte).toHaveBeenCalledWith(
        'scheduled_start',
        range.start.toISOString(),
      );
      expect(list.lt).toHaveBeenCalledWith(
        'scheduled_start',
        range.end.toISOString(),
      );
      // Pending and rejected jobs are never on the Today list (CAP-4, CAP-7).
      expect(list.not).toHaveBeenCalledWith(
        'status',
        'in',
        '(pending_approval,rejected)',
      );
      // No status filter — parity with GET /jobs?scope=today: the FE drops
      // completed/cancelled rows from display, the payload stays honest.
      expect(list.order).toHaveBeenCalledWith('scheduled_start', {
        ascending: true,
      });
      expect(list.order).toHaveBeenCalledWith('id', { ascending: true });
      expect(list.eq).not.toHaveBeenCalledWith('status', expect.anything());
    });

    it('default scope (all) keeps created_at DESC with no day window', async () => {
      const { listBuilders } = mockAdmin({});

      await service.getMyProfile(ownerUser, {});

      const list = listBuilders[0];
      expect(list.gte).not.toHaveBeenCalled();
      expect(list.lt).not.toHaveBeenCalled();
      expect(list.order).toHaveBeenCalledWith('created_at', {
        ascending: false,
      });
      expect(list.order).toHaveBeenCalledWith('id', { ascending: false });
    });

    it("jobsScope='today' paginates with a scheduled_start-ASC keyset cursor", async () => {
      const { listBuilders } = mockAdmin({});
      const cursor = encodeCursor(
        '11111111-1111-4111-8111-111111111111',
        '2026-06-21T04:00:00.000Z',
        'profile-jobs-today',
      );

      await service.getMyProfile(ownerUser, {
        jobsScope: 'today',
        jobsCursor: cursor,
      });

      expect(listBuilders[0].or).toHaveBeenCalledWith(
        'scheduled_start.gt.2026-06-21T04:00:00.000Z,' +
          'and(scheduled_start.eq.2026-06-21T04:00:00.000Z,' +
          'id.gt.11111111-1111-4111-8111-111111111111)',
      );
    });

    it('rejects a profile-jobs cursor on the today scope (and vice versa) with 400', async () => {
      const wrongScope = encodeCursor(
        '11111111-1111-4111-8111-111111111111',
        '2026-06-21T00:00:00.000Z',
        'profile-jobs',
      );
      mockAdmin({});

      await expect(
        service.getMyProfile(ownerUser, {
          jobsScope: 'today',
          jobsCursor: wrongScope,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a profile-jobs-today cursor on the default scope with 400', async () => {
      const todayCursor = encodeCursor(
        '11111111-1111-4111-8111-111111111111',
        '2026-06-21T04:00:00.000Z',
        'profile-jobs-today',
      );
      mockAdmin({});

      await expect(
        service.getMyProfile(ownerUser, { jobsCursor: todayCursor }),
      ).rejects.toThrow(BadRequestException);
    });

    it('mints next cursors with the scope-matching tag', async () => {
      // Two pages' worth of rows: hasMore true, so a nextCursor is minted.
      // UUID ids — decodeCursor validates the payload's id format.
      const rows = [
        jobRow(
          'a1111111-1111-4111-8111-111111111111',
          'scheduled',
          '2026-06-21T04:00:00Z',
        ),
        jobRow(
          'a2222222-2222-4222-8222-222222222222',
          'scheduled',
          '2026-06-21T05:00:00Z',
        ),
      ];
      mockAdmin({
        jobsList: { data: rows, error: null },
        jobCounts: {
          today: 0,
          upcoming: 0,
          overdue: 0,
          completed: 0,
          cancelled: 0,
        },
      });

      const result = await service.getMyProfile(ownerUser, {
        jobsScope: 'today',
        jobsLimit: 1,
      });

      expectCompany(result);
      expect(result.jobs.hasMore).toBe(true);
      const decoded = decodeCursor(result.jobs.nextCursor as string);
      expect(decoded.scope).toBe('profile-jobs-today');
      expect(decoded.id).toBe('a1111111-1111-4111-8111-111111111111');
      expect(decoded.createdAt).toBe('2026-06-21T04:00:00Z');
    });
  });

  // ---------------------------------------------------------------------------
  // 180-day free trial + subscription window (CAP-3/CAP-5)
  // ---------------------------------------------------------------------------

  describe('subscriptionAccess and daysLeftInPlan — boundaries', () => {
    const END_ISO = '2027-01-31T00:00:00.000Z';
    const END_MS = Date.parse(END_ISO);
    const DAY = 24 * 60 * 60 * 1000;

    it('reads active before the end and expired exactly at it', () => {
      expect(subscriptionAccess(END_ISO, END_MS - 1)).toBe('active');
      // The instant the plan ends closes access — not one tick later.
      expect(subscriptionAccess(END_ISO, END_MS)).toBe('expired');
      expect(subscriptionAccess(END_ISO, END_MS + 1)).toBe('expired');
    });

    it('counts whole days left, up to the 7-day reminder boundary', () => {
      expect(daysLeftInPlan(END_ISO, 'active', END_MS - 7 * DAY)).toBe(7);
      // Any part of a day still counts as one day left.
      expect(daysLeftInPlan(END_ISO, 'active', END_MS - 7 * DAY + 1)).toBe(7);
      expect(daysLeftInPlan(END_ISO, 'active', END_MS - 8 * DAY)).toBe(8);
    });

    it('has no days left once the plan has expired', () => {
      expect(daysLeftInPlan(END_ISO, 'expired', END_MS - DAY)).toBeNull();
      expect(
        daysLeftInPlan(END_ISO, subscriptionAccess(END_ISO, END_MS), END_MS),
      ).toBeNull();
    });

    it('treats a missing date as active, with nothing to count down', () => {
      expect(subscriptionAccess(null, END_MS)).toBe('active');
      expect(daysLeftInPlan(null, 'active', END_MS)).toBeNull();
    });

    it('fails safe on an unreadable date: active, no days left', () => {
      expect(subscriptionAccess('not-a-date', END_MS)).toBe('active');
      expect(daysLeftInPlan('not-a-date', 'active', END_MS)).toBeNull();
    });
  });

  describe('getMyProfile — renewal reminder', () => {
    const NOW_ISO = '2026-12-01T00:00:00Z';
    const NOW_MS = Date.parse(NOW_ISO);
    const DAY = 24 * 60 * 60 * 1000;

    /** The shared tenant row with its end moved `days` from the pinned now. */
    function tenantEndingInDays(days: number) {
      return {
        data: {
          ...tenantRow,
          validity_until: new Date(NOW_MS + days * DAY).toISOString(),
        },
        error: null,
      };
    }

    it('asks for a renewal with 7 days left', async () => {
      mockAdmin({ tenant: tenantEndingInDays(7) });

      const result = await withPinnedClock(NOW_ISO, () =>
        service.getMyProfile(ownerUser, {}),
      );

      expect(result.subscription).toEqual({
        validUntil: '2026-12-08T00:00:00.000Z',
        planName: 'Growth',
        billingCycle: 'Monthly',
        autoRenews: false,
        access: 'active',
        daysLeft: 7,
        renewalDue: true,
        trial: null,
      });
    });

    it('stays quiet with 8 days left', async () => {
      mockAdmin({ tenant: tenantEndingInDays(8) });

      const result = await withPinnedClock(NOW_ISO, () =>
        service.getMyProfile(ownerUser, {}),
      );

      expect(result.subscription).toEqual({
        validUntil: '2026-12-09T00:00:00.000Z',
        planName: 'Growth',
        billingCycle: 'Monthly',
        autoRenews: false,
        access: 'active',
        daysLeft: 8,
        renewalDue: false,
        trial: null,
      });
    });

    it('reports expired with no days left and no renewal nag after the end', async () => {
      mockAdmin({ tenant: tenantEndingInDays(-1) });

      const result = await withPinnedClock(NOW_ISO, () =>
        service.getMyProfile(ownerUser, {}),
      );

      expect(result.subscription).toEqual({
        validUntil: '2026-11-30T00:00:00.000Z',
        planName: 'Growth',
        billingCycle: 'Monthly',
        autoRenews: false,
        access: 'expired',
        daysLeft: null,
        renewalDue: false,
        trial: null,
      });
    });

    it('fails safe on an unreadable date: active, no countdown, no nag', async () => {
      mockAdmin({
        tenant: {
          data: { ...tenantRow, validity_until: 'not-a-date' },
          error: null,
        },
      });

      const result = await withPinnedClock(NOW_ISO, () =>
        service.getMyProfile(ownerUser, {}),
      );

      expect(result.subscription).toEqual({
        validUntil: null,
        planName: 'Growth',
        billingCycle: 'Monthly',
        autoRenews: false,
        access: 'active',
        daysLeft: null,
        renewalDue: false,
        trial: null,
      });
    });
  });

  describe('getMyProfile — trial', () => {
    const NOW_ISO = '2026-12-01T00:00:00Z';
    const NOW_MS = Date.parse(NOW_ISO);
    const DAY = 24 * 60 * 60 * 1000;
    const TRIAL_END = new Date(NOW_MS + 30 * DAY).toISOString();

    /** The shared tenant row carrying a trial window. */
    function trialTenant(
      patch: {
        trial_ends_at?: string | null;
        trial_welcome_seen_at?: string | null;
      } = {},
    ) {
      return {
        data: {
          ...tenantRow,
          trial_ends_at: TRIAL_END,
          trial_welcome_seen_at: null,
          ...patch,
        },
        error: null,
      };
    }

    it('shows the owner the live trial window and the unread welcome', async () => {
      mockAdmin({ tenant: trialTenant() });

      const result = await withPinnedClock(NOW_ISO, () =>
        service.getMyProfile(ownerUser, {}),
      );

      expect(result.subscription.trial).toEqual({
        endsAt: TRIAL_END,
        welcomeSeen: false,
      });
      // The trial window rides the same plan facts as the paid banner.
      expect(result.subscription.access).toBe('active');
    });

    it('reports welcomeSeen once the one-time flag is set', async () => {
      mockAdmin({
        tenant: trialTenant({ trial_welcome_seen_at: '2026-11-30T10:00:00Z' }),
      });

      const result = await withPinnedClock(NOW_ISO, () =>
        service.getMyProfile(ownerUser, {}),
      );

      expect(result.subscription.trial).toEqual({
        endsAt: TRIAL_END,
        welcomeSeen: true,
      });
    });

    it('drops the trial block after the trial end', async () => {
      mockAdmin({
        tenant: trialTenant({
          trial_ends_at: new Date(NOW_MS - 1).toISOString(),
        }),
      });

      const result = await withPinnedClock(NOW_ISO, () =>
        service.getMyProfile(ownerUser, {}),
      );

      expect(result.subscription.trial).toBeNull();
    });

    it('never shows the trial block to an employee', async () => {
      mockAdmin({
        ownRow: { data: ownTechnicianRow, error: null },
        ownMembership: { data: technicianMembership, error: null },
        tenant: trialTenant(),
      });

      const result = await withPinnedClock(NOW_ISO, () =>
        service.getMyProfile(technicianUser, {}),
      );

      expect(result.role).toBe(Role.EMPLOYEE);
      expect(result.subscription.trial).toBeNull();
    });

    it('never shows the trial block to a viewer', async () => {
      const viewerUser: RequestUser = { ...ownerUser, role: Role.VIEWER };
      mockAdmin({ tenant: trialTenant() });

      const result = await withPinnedClock(NOW_ISO, () =>
        service.getMyProfile(viewerUser, {}),
      );

      expect(result.subscription.trial).toBeNull();
    });

    it('never shows the trial block to Fenzit staff carrying the owner role', async () => {
      // Staff keep the owner role for some tenants; the welcome write already
      // refuses them, so the trial block must stay hidden too — otherwise the
      // welcome would reappear on every load and the banner would read
      // "Trial Plan" for staff.
      const staffOwner: RequestUser = { ...ownerUser, platformAdmin: true };
      mockAdmin({ tenant: trialTenant() });

      const result = await withPinnedClock(NOW_ISO, () =>
        service.getMyProfile(staffOwner, {}),
      );

      expect(result.subscription.trial).toBeNull();
    });

    it('keeps the documented defaults for an owner with no company', async () => {
      mockAdmin({});
      const noCompany: RequestUser = { ...ownerUser, tenantId: null };

      const result = await service.getMyProfile(noCompany, {});

      expect(result.tenant).toBeNull();
      expect(result.subscription).toEqual({
        validUntil: null,
        planName: 'Enterprise',
        billingCycle: 'Annual',
        autoRenews: true,
        access: 'active',
        daysLeft: null,
        renewalDue: false,
        trial: null,
      });
    });
  });

  describe('markTrialWelcomeSeen', () => {
    type Filter = [op: string, column: string, value: unknown];

    /**
     * A fake `tenants` table that behaves like the real guarded UPDATE: the
     * write only lands while `trial_welcome_seen_at` is NULL, so a second call
     * cannot move the recorded instant. Every statement is recorded.
     */
    function mockTrialTenants(
      opts: { seenAt?: string | null; error?: unknown } = {},
    ) {
      const state = { seenAt: opts.seenAt ?? null };
      const statements: Array<{
        patch: Record<string, unknown>;
        filters: Filter[];
      }> = [];
      const from = jest.fn((table: string) => {
        if (table === 'effective_app_modules_v') return emptyModuleChain();
        if (table !== 'tenants') throw new Error(`unexpected table ${table}`);
        return {
          update: (patch: Record<string, unknown>) => {
            const filters: Filter[] = [];
            const node = {
              eq: (column: string, value: unknown) => {
                filters.push(['eq', column, value]);
                return node;
              },
              is: (column: string, value: unknown) => {
                filters.push(['is', column, value]);
                statements.push({ patch, filters });
                if (opts.error) return Promise.resolve({ error: opts.error });
                if (state.seenAt === null) {
                  state.seenAt = patch.trial_welcome_seen_at as string;
                }
                return Promise.resolve({ error: null, data: null });
              },
            };
            return node;
          },
        };
      });
      supabaseClientFactory.createAdmin.mockReturnValue({ from } as never);
      return { from, state, statements };
    }

    it('records the instant once, scoped to the owner’s company and only while unread', async () => {
      const { statements, state } = mockTrialTenants();

      const result = await service.markTrialWelcomeSeen(ownerUser);

      expect(result).toEqual({ welcomeSeen: true });
      expect(statements).toHaveLength(1);
      expect(statements[0].filters).toEqual([
        ['eq', 'id', 'tenant-uuid'],
        ['is', 'trial_welcome_seen_at', null],
      ]);
      const seenAt = statements[0].patch.trial_welcome_seen_at as string;
      expect(Date.parse(seenAt)).not.toBeNaN();
      // The same instant stamps updated_at — one write, one clock reading.
      expect(statements[0].patch.updated_at).toBe(seenAt);
      expect(state.seenAt).toBe(seenAt);
    });

    it('does not overwrite the first instant on a second call (idempotent)', async () => {
      const { statements, state } = mockTrialTenants();

      await service.markTrialWelcomeSeen(ownerUser);
      const first = state.seenAt;

      await service.markTrialWelcomeSeen(ownerUser);

      expect(statements).toHaveLength(2);
      // The second statement kept the same NULL guard, so the row it matched
      // first is no longer eligible and the stored instant is unchanged.
      expect(statements[1].filters).toEqual(statements[0].filters);
      expect(state.seenAt).toBe(first);
    });

    it('refuses an employee with 403 and the documented message', async () => {
      const { from } = mockTrialTenants();

      const error = await service
        .markTrialWelcomeSeen(technicianUser)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toEqual({
        error_code: ErrorCode.FORBIDDEN,
        message: 'Only the company owner can acknowledge the trial welcome',
      });
      expect(from).not.toHaveBeenCalled();
    });

    it('refuses a platform admin (the welcome is owner-only)', async () => {
      const { from } = mockTrialTenants();
      const staff: RequestUser = {
        ...ownerUser,
        role: Role.PLATFORM_ADMIN,
        platformAdmin: true,
      };

      await expect(service.markTrialWelcomeSeen(staff)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(from).not.toHaveBeenCalled();
    });

    it('refuses an owner who has no company yet', async () => {
      const { from } = mockTrialTenants();
      const noCompany: RequestUser = { ...ownerUser, tenantId: null };

      await expect(
        service.markTrialWelcomeSeen(noCompany),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(from).not.toHaveBeenCalled();
    });

    it('returns 500 with the documented message when the write fails', async () => {
      mockTrialTenants({ error: { code: '08006' } });

      const error = await service
        .markTrialWelcomeSeen(ownerUser)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getResponse()).toEqual({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Could not save the trial welcome',
      });
    });
  });

  describe('updateMyProfile — the person’s own save (2026-12-02)', () => {
    const employmentRow = {
      user_id: 'tech-uuid',
      employee_code: 'EMP-004',
      join_date: '2026-01-01',
      exit_date: null,
      pan: null,
      date_of_birth: '1990-01-01',
      father_name: null,
      mother_name: null,
      spouse_name: null,
      pf_account_number: null,
      uan_number: null,
      designation: 'Technician',
      department: null,
      bank_account_number: null,
      ifsc_code: null,
      bank_name: null,
    };
    const rpc = jest.fn().mockResolvedValue({ error: null });

    beforeEach(() => {
      supabaseClientFactory.createAdmin.mockReturnValue({ rpc } as never);
      jest
        .spyOn(service, 'getMyProfile')
        .mockResolvedValue({} as UserProfileResponse);
      pgQuery.mockImplementation((sql: string) => {
        if (sql.trimStart().startsWith('select')) {
          return Promise.resolve({ rows: [employmentRow], rowCount: 1 });
        }
        if (sql.includes('update public.memberships')) {
          return Promise.resolve({
            rows: [{ ...employmentRow, father_name: 'Ramesh' }],
            rowCount: 1,
          });
        }
        return Promise.resolve({ rows: [], rowCount: 1 });
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
      rpc.mockClear();
    });

    it('writes a personal field through the membership update and audits the field name', async () => {
      await service.updateMyProfile(technicianUser, { fatherName: 'Ramesh' });

      const statements = (pgQuery.mock.calls as Array<[string]>).map(
        ([sql]) => sql,
      );
      expect(
        statements.some((sql) => sql.includes('update public.memberships')),
      ).toBe(true);
      expect(
        statements.some((sql) => sql.includes('update public.users')),
      ).toBe(false);
      const auditCall = (
        rpc.mock.calls as Array<
          [
            string,
            { p_action: string; p_details: { changed_fields: string[] } },
          ]
        >
      ).find(([name]) => name === 'write_audit_row');
      expect(auditCall?.[1].p_action).toBe('user.profile_update');
      expect(auditCall?.[1].p_details.changed_fields).toContain('father_name');
    });

    it('writes name and email on the users row without touching the membership', async () => {
      await service.updateMyProfile(technicianUser, {
        name: 'Ravi K',
        email: 'ravi@example.com',
      });

      const statements = (pgQuery.mock.calls as Array<[string]>).map(
        ([sql]) => sql,
      );
      expect(
        statements.some((sql) => sql.includes('update public.memberships')),
      ).toBe(false);
      expect(
        statements.some((sql) => sql.includes('update public.users')),
      ).toBe(true);
      const usersCall = (pgQuery.mock.calls as Array<[string, unknown[]]>).find(
        ([sql]) => sql.includes('update public.users'),
      )!;
      expect(usersCall[1]).toEqual(['tech-uuid', 'Ravi K', 'ravi@example.com']);
    });

    it('answers 409 EMAIL_TAKEN when the email belongs to another account', async () => {
      pgQuery.mockImplementation((sql: string) => {
        if (sql.includes('update public.users')) {
          return Promise.reject(
            Object.assign(new Error('duplicate email'), {
              code: '23505',
              constraint: 'users_email_key',
            }),
          );
        }
        return Promise.resolve({ rows: [], rowCount: 1 });
      });

      const error = await service
        .updateMyProfile(technicianUser, { email: 'taken@example.com' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        error_code: ErrorCode.EMAIL_TAKEN,
      });
    });

    it('refuses an empty save before writing anything', async () => {
      const error = await service
        .updateMyProfile(technicianUser, {})
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(UnprocessableEntityException);
      expect(pgQuery).not.toHaveBeenCalled();
    });

    it('refuses work details for a person with no company', async () => {
      const staff: RequestUser = {
        userId: 'staff-uuid',
        tenantId: null,
        role: Role.PLATFORM_ADMIN,
        platformAdmin: true,
        rawJwt: 'jwt',
      };

      const error = await service
        .updateMyProfile(staff, { designation: 'Support' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(pgQuery).not.toHaveBeenCalled();
    });

    it('refuses a date of birth that is under 14', async () => {
      const tooYoung = new Date(Date.now() - 13 * 365 * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);

      const error = await service
        .updateMyProfile(technicianUser, { dateOfBirth: tooYoung })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(UnprocessableEntityException);
    });
  });
});
