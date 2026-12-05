import {
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AppModulesService } from './app-modules.service';
import {
  AppModuleMembersQueryDto,
  SetCompanyAppModuleDto,
  SetMemberAppModuleDto,
} from './dto/app-modules.dto';
import { APP_MODULE_DEFAULT, APP_MODULE_KEYS } from './app-modules.types';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { listCompanyMembers } from '../common/members/company-members';
import type { RequestUser } from '../common/interfaces/request-user.interface';

/**
 * The one resolver and the owner's write surface for the employee-app
 * components (SPEC-employee-app-visibility). The database is faked by table so
 * each case states the row it needs; the transaction fake records every
 * statement, which is how "no-op writes stay silent" is proven.
 */
jest.mock('../common/members/company-members', () => ({
  listCompanyMembers: jest.fn(),
}));

const listCompanyMembersMock = listCompanyMembers as jest.Mock;

const owner: RequestUser = {
  userId: 'owner-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

interface TableResult {
  data?: unknown;
  error?: unknown;
  count?: number;
}

type TableHandler = TableResult | TableResult[];

function builder(result: TableResult) {
  const b: Record<string, unknown> = {};
  for (const method of ['select', 'order', 'eq', 'not', 'in', 'limit'])
    b[method] = () => b;
  b.maybeSingle = () => Promise.resolve(result);
  b.then = (resolve: (value: unknown) => unknown) =>
    Promise.resolve(result).then(resolve);
  return b;
}

/** `from(table)` answers with that table's next scripted result. */
function makeAdmin(tables: Record<string, TableHandler> = {}) {
  const seen = new Map<string, number>();
  const from = jest.fn((table: string) => {
    const handler = tables[table];
    if (handler === undefined) return builder({ data: [], error: null });
    const index = seen.get(table) ?? 0;
    seen.set(table, index + 1);
    const result = Array.isArray(handler)
      ? (handler[Math.min(index, handler.length - 1)] ?? {})
      : handler;
    return builder(result);
  });
  return { createAdmin: () => ({ from }), from };
}

interface Tracked {
  text: string;
  params: unknown[];
}

function makeTx(
  opts: {
    lockRowCount?: number;
    member?: { id: string; is_owner: boolean; status: string } | null;
    companyEnabled?: boolean | null;
    memberEnabled?: boolean | null;
    auditRowCount?: number;
  } = {},
) {
  const queries: Tracked[] = [];
  const tx = {
    query: (text: string, params: unknown[] = []) => {
      queries.push({ text, params });
      if (text.includes('from public.tenants')) {
        return Promise.resolve({
          rows: [],
          rowCount: opts.lockRowCount ?? 1,
        });
      }
      // Before the table branches: the audit statements read `users` and
      // `memberships` too, so their guards must not be answered as data reads.
      if (text.includes('insert into public.audit_log')) {
        const targets = params[3];
        return Promise.resolve({
          rows: [],
          rowCount:
            opts.auditRowCount ?? (Array.isArray(targets) ? targets.length : 1),
        });
      }
      if (text.includes('from public.memberships')) {
        return Promise.resolve(
          opts.member
            ? { rows: [opts.member], rowCount: 1 }
            : { rows: [], rowCount: 0 },
        );
      }
      if (text.includes('from public.company_app_modules')) {
        return Promise.resolve(
          opts.companyEnabled == null
            ? { rows: [], rowCount: 0 }
            : { rows: [{ enabled: opts.companyEnabled }], rowCount: 1 },
        );
      }
      if (text.includes('from public.membership_app_modules')) {
        return Promise.resolve(
          opts.memberEnabled == null
            ? { rows: [], rowCount: 0 }
            : { rows: [{ enabled: opts.memberEnabled }], rowCount: 1 },
        );
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    },
  };
  const pg = {
    withTransaction: <T>(work: (client: typeof tx) => Promise<T>) => work(tx),
  };
  return { queries, pg };
}

function make(
  opts: {
    tables?: Record<string, TableHandler>;
    tx?: Parameters<typeof makeTx>[0];
  } = {},
) {
  const admin = makeAdmin(opts.tables);
  const tx = makeTx(opts.tx);
  const service = new AppModulesService(admin as never, tx.pg as never);
  return { service, queries: tx.queries, admin };
}

const member = (over: Record<string, unknown> = {}) => ({
  membershipId: 'mem-1',
  userId: 'user-1',
  name: 'Meena Kulkarni',
  email: null,
  countryCode: '+91',
  phoneNumber: '9820011111',
  employeeCode: 'EMP-001',
  role: Role.EMPLOYEE,
  status: 'active' as const,
  ...over,
});

beforeEach(() => {
  listCompanyMembersMock.mockReset();
});

describe('AppModulesService.resolveForUser', () => {
  it('answers the catalog defaults for a caller with no company, without a read', async () => {
    const { service, admin } = make();
    await expect(service.resolveForUser(null, 'u1')).resolves.toEqual(
      APP_MODULE_DEFAULT,
    );
    expect(admin.from).not.toHaveBeenCalled();
  });

  it('overlays the stored rows on the defaults and ignores an unknown key', async () => {
    const { service } = make({
      tables: {
        effective_app_modules_v: {
          data: [
            { module_key: 'payslips', enabled: false },
            { module_key: 'create_jobs', enabled: true },
            { module_key: 'not_a_module', enabled: true },
          ],
          error: null,
        },
      },
    });

    const map = await service.resolveForUser('tenant-A', 'user-1');
    expect(map.payslips).toBe(false);
    expect(map.create_jobs).toBe(true);
    // Untouched keys keep their default, and the stray key is not added.
    expect(map.apply_leave).toBe(true);
    expect(Object.keys(map).sort()).toEqual([...APP_MODULE_KEYS].sort());
  });

  it('a failed read is a 500, never a silent default map', async () => {
    const { service } = make({
      tables: {
        effective_app_modules_v: { data: null, error: { message: 'x' } },
      },
    });

    await expect(
      service.resolveForUser('tenant-A', 'user-1'),
    ).rejects.toMatchObject({
      status: 500,
      response: { error_code: ErrorCode.INTERNAL_SERVER_ERROR },
    });
  });
});

describe('AppModulesService.isEnabled / assertEnabled', () => {
  it('a missing row answers the catalog default, not false', async () => {
    const { service } = make({
      tables: { effective_app_modules_v: { data: null, error: null } },
    });

    await expect(service.isEnabled('tenant-A', 'u1', 'payslips')).resolves.toBe(
      true,
    );
    await expect(
      service.isEnabled('tenant-A', 'u1', 'create_jobs'),
    ).resolves.toBe(false);
  });

  it('a read error is a 500 rather than an accidental refusal', async () => {
    const { service } = make({
      tables: {
        effective_app_modules_v: { data: null, error: { message: 'x' } },
      },
    });

    await expect(
      service.isEnabled('tenant-A', 'u1', 'payslips'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('a disabled component is refused with the stable code and its label', async () => {
    const { service } = make({
      tables: {
        effective_app_modules_v: { data: { enabled: false }, error: null },
      },
    });

    const error = await service
      .assertEnabled('tenant-A', 'u1', 'payslips')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toEqual({
      error_code: ErrorCode.APP_MODULE_DISABLED,
      message:
        'Your company has turned off Payslips. Please contact them if you need access.',
    });
  });

  it('an enabled component passes', async () => {
    const { service } = make({
      tables: {
        effective_app_modules_v: { data: { enabled: true }, error: null },
      },
    });
    await expect(
      service.assertEnabled('tenant-A', 'u1', 'payslips'),
    ).resolves.toBeUndefined();
  });
});

describe('AppModulesService.getSettings', () => {
  it('falls back to the catalog default, counts overrides and names affected managers', async () => {
    const { service } = make({
      tables: {
        app_modules: {
          data: [
            {
              key: 'apply_leave',
              label: 'Apply for leave',
              description: 'Apply and see your requests',
              default_enabled: true,
              sort_order: 1,
            },
            {
              key: 'create_jobs',
              label: 'Create jobs',
              description: 'Add jobs from the phone',
              default_enabled: false,
              sort_order: 7,
            },
          ],
          error: null,
        },
        company_app_modules: {
          data: [{ module_key: 'apply_leave', enabled: false }],
          error: null,
        },
        effective_app_modules_v: {
          data: [
            { module_key: 'apply_leave' },
            { module_key: 'apply_leave' },
            { module_key: 'create_jobs' },
          ],
          error: null,
        },
        memberships: [
          // Who reports to whom, then those people's roles.
          {
            data: [
              { manager_id: 'manager-1' },
              { manager_id: 'manager-1' },
              { manager_id: 'owner-1' },
            ],
            error: null,
          },
          {
            data: [
              { user_id: 'manager-1', is_owner: false },
              { user_id: 'owner-1', is_owner: true },
            ],
            error: null,
          },
        ],
        users: {
          data: [{ id: 'manager-1', name: 'Ravi Shah' }],
          error: null,
        },
      },
    });

    const settings = await service.getSettings(owner);
    expect(settings.modules).toEqual([
      {
        key: 'apply_leave',
        label: 'Apply for leave',
        description: 'Apply and see your requests',
        defaultEnabled: true,
        companyEnabled: false,
        overrideCount: 2,
      },
      {
        key: 'create_jobs',
        label: 'Create jobs',
        description: 'Add jobs from the phone',
        defaultEnabled: false,
        companyEnabled: false,
        overrideCount: 1,
      },
    ]);
    // The owner approves people, but their own team screen never changes.
    expect(settings.managersWithReports).toEqual([
      { userId: 'manager-1', name: 'Ravi Shah', directReports: 2 },
    ]);
  });

  it('a failed managers read costs the caution line, not the settings', async () => {
    const { service } = make({
      tables: {
        app_modules: { data: [], error: null },
        company_app_modules: { data: [], error: null },
        effective_app_modules_v: { data: [], error: null },
        memberships: { data: null, error: { message: 'x' } },
      },
    });

    await expect(service.getSettings(owner)).resolves.toEqual({
      modules: [],
      managersWithReports: [],
    });
  });

  it('a failed catalog read is a 500', async () => {
    const { service } = make({
      tables: {
        app_modules: { data: null, error: { message: 'x' } },
        company_app_modules: { data: [], error: null },
        effective_app_modules_v: { data: [], error: null },
        memberships: { data: [], error: null },
      },
    });

    await expect(service.getSettings(owner)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });

  it('a caller with no company is refused before any read', async () => {
    const { service, admin } = make();
    await expect(
      service.getSettings({ ...owner, tenantId: null }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(admin.from).not.toHaveBeenCalled();
  });
});

describe('AppModulesService.listMembers', () => {
  beforeEach(() => {
    listCompanyMembersMock.mockResolvedValue([
      member({ membershipId: 'mem-1', userId: 'user-1' }),
      member({
        membershipId: 'mem-2',
        userId: 'user-2',
        name: 'Sunita Rao',
        employeeCode: 'EMP-002',
        phoneNumber: '9820022222',
      }),
      member({
        membershipId: 'mem-3',
        userId: 'user-3',
        name: 'Owner',
        role: Role.COMPANY_ADMIN,
        isOwner: true,
      }),
    ]);
  });

  it('lists everyone configurable, owners excluded, with resolved values', async () => {
    const { service } = make({
      tables: {
        effective_app_modules_v: {
          data: [
            {
              membership_id: 'mem-1',
              module_key: 'payslips',
              enabled: false,
              override_enabled: false,
              company_enabled: true,
            },
          ],
          error: null,
        },
      },
    });

    const page = await service.listMembers(owner, {});
    expect(page.total).toBe(2);
    expect(page.rows.map((r) => r.userId)).toEqual(['user-1', 'user-2']);
    expect(page.rows[0].overrides).toEqual({ payslips: false });
    expect(page.rows[0].effective.payslips).toBe(false);
    // A person with no rows answers the catalog defaults.
    expect(page.rows[1].effective).toEqual(APP_MODULE_DEFAULT);
    expect(page.rows[1].overrides).toEqual({});
  });

  it('searches name, employee code and phone digits', async () => {
    const { service } = make();
    const byName = await service.listMembers(owner, { q: 'sunita' });
    expect(byName.rows.map((r) => r.userId)).toEqual(['user-2']);

    const byCode = await service.listMembers(owner, { q: 'emp-001' });
    expect(byCode.rows.map((r) => r.userId)).toEqual(['user-1']);

    const byPhone = await service.listMembers(owner, { q: '+91 98200 22222' });
    expect(byPhone.rows.map((r) => r.userId)).toEqual(['user-2']);
  });

  it('a numeric search never matches someone with no phone on file', async () => {
    listCompanyMembersMock.mockResolvedValue([
      member({ membershipId: 'mem-1', userId: 'user-1' }),
      member({
        membershipId: 'mem-9',
        userId: 'user-9',
        name: 'No Phone',
        employeeCode: 'EMP-009',
        phoneNumber: '',
      }),
    ]);
    const { service } = make();

    const page = await service.listMembers(owner, { q: '98200' });
    expect(page.rows.map((r) => r.userId)).toEqual(['user-1']);
  });

  it('pages the filtered list and clamps the request', async () => {
    const { service } = make();
    const page = await service.listMembers(owner, { page: 2, pageSize: 1 });
    expect(page).toMatchObject({ total: 2, page: 2, pageSize: 1 });
    expect(page.rows.map((r) => r.userId)).toEqual(['user-2']);

    const clamped = await service.listMembers(owner, {
      page: 0,
      pageSize: 500,
    });
    expect(clamped).toMatchObject({ page: 1, pageSize: 100 });
  });
});

describe('AppModulesService.getMember', () => {
  it('404s for someone who is not a member of this company', async () => {
    listCompanyMembersMock.mockResolvedValue([member()]);
    const { service } = make();

    const error = await service
      .getMember(owner, 'stranger')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toMatchObject({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
    });
  });

  it('includes a removed person and resolves who last changed a component', async () => {
    listCompanyMembersMock.mockResolvedValue([member({ status: 'removed' })]);
    const { service, admin } = make({
      tables: {
        app_modules: {
          data: [
            {
              key: 'payslips',
              label: 'Payslips',
              description: 'See payslips',
              default_enabled: true,
              sort_order: 5,
            },
            {
              key: 'your_team',
              label: 'Your team',
              description: 'See your team',
              default_enabled: true,
              sort_order: 6,
            },
          ],
          error: null,
        },
        effective_app_modules_v: {
          data: [
            {
              membership_id: 'mem-1',
              module_key: 'payslips',
              enabled: false,
              override_enabled: false,
              company_enabled: true,
              updated_at: '2026-12-01T10:00:00Z',
              updated_by: 'owner-1',
            },
          ],
          error: null,
        },
        users: { data: [{ id: 'owner-1', name: 'Anita Desai' }], error: null },
      },
    });

    const detail = await service.getMember(owner, 'user-1');
    expect(detail.status).toBe('removed');
    expect(detail.modules[0]).toEqual({
      key: 'payslips',
      label: 'Payslips',
      companyEnabled: true,
      overrideEnabled: false,
      effective: false,
      updatedAt: '2026-12-01T10:00:00Z',
      updatedBy: 'owner-1',
      updatedByName: 'Anita Desai',
    });
    // A component with no view row answers the catalog default.
    expect(detail.modules[1]).toMatchObject({
      companyEnabled: true,
      overrideEnabled: null,
      effective: true,
      updatedByName: null,
    });
    expect(admin.from).toHaveBeenCalledWith('users');
  });
});

describe('AppModulesService.setCompanyModule', () => {
  it('writes the value and one company audit row with old and new', async () => {
    const { service, queries } = make({ tx: { companyEnabled: true } });

    await expect(
      service.setCompanyModule(owner, 'payslips', false),
    ).resolves.toEqual({ moduleKey: 'payslips', enabled: false });

    const insert = queries.find((q) =>
      q.text.includes('insert into public.company_app_modules'),
    );
    expect(insert?.params).toEqual(['tenant-A', 'payslips', false, 'owner-1']);

    const audit = queries.find((q) =>
      q.text.includes('insert into public.audit_log'),
    );
    expect(audit?.params[2]).toBe('app_module.company_change');
    expect(JSON.parse(String(audit?.params[3]))).toEqual({
      moduleKey: 'payslips',
      oldEnabled: true,
      newEnabled: false,
    });
  });

  it('a save that changes nothing writes nothing and audits nothing', async () => {
    const { service, queries } = make({ tx: { companyEnabled: false } });

    await service.setCompanyModule(owner, 'payslips', false);

    expect(
      queries.filter((q) =>
        q.text.includes('insert into public.company_app_modules'),
      ),
    ).toHaveLength(0);
    expect(
      queries.filter((q) => q.text.includes('insert into public.audit_log')),
    ).toHaveLength(0);
  });

  it('a company that cannot be locked is a 404 that names the company, not a person', async () => {
    const { service, queries } = make({ tx: { lockRowCount: 0 } });

    const error = await service
      .setCompanyModule(owner, 'payslips', false)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toEqual({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message:
        'Your company could not be found. Please contact Fenzit support.',
    });
    expect(queries).toHaveLength(1);
  });

  it('a caller with no company is refused before the transaction', async () => {
    const { service, queries } = make();
    await expect(
      service.setCompanyModule({ ...owner, tenantId: null }, 'payslips', false),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(queries).toHaveLength(0);
  });
});

describe('AppModulesService.setMemberModule', () => {
  it('writes an override and one audit row naming the person', async () => {
    const { service, queries } = make({
      tx: {
        member: { id: 'mem-1', is_owner: false, status: 'active' },
        memberEnabled: null,
      },
    });

    await expect(
      service.setMemberModule(owner, 'user-1', 'create_jobs', true),
    ).resolves.toEqual({ moduleKey: 'create_jobs', enabled: true });

    const insert = queries.find((q) =>
      q.text.includes('insert into public.membership_app_modules'),
    );
    expect(insert?.params).toEqual([
      'mem-1',
      'tenant-A',
      'create_jobs',
      true,
      'owner-1',
    ]);

    const audit = queries.find((q) =>
      q.text.includes('insert into public.audit_log'),
    );
    expect(audit?.params[2]).toBe('app_module.member_change');
    expect(audit?.params[3]).toEqual(['user-1']);
    expect(JSON.parse(String(audit?.params[4]))).toEqual({
      moduleKey: 'create_jobs',
      oldEnabled: null,
      newEnabled: true,
    });
  });

  it('clearing an override deletes the row and audits the clear', async () => {
    const { service, queries } = make({
      tx: {
        member: { id: 'mem-1', is_owner: false, status: 'active' },
        memberEnabled: true,
      },
    });

    await service.setMemberModule(owner, 'user-1', 'create_jobs', null);

    expect(
      queries.find((q) =>
        q.text.includes('delete from public.membership_app_modules'),
      )?.params,
    ).toEqual(['mem-1', 'create_jobs']);
    const audit = queries.find((q) =>
      q.text.includes('insert into public.audit_log'),
    );
    expect(JSON.parse(String(audit?.params[4]))).toEqual({
      moduleKey: 'create_jobs',
      oldEnabled: true,
      newEnabled: null,
    });
  });

  it('clearing a value that was never overridden is silent', async () => {
    const { service, queries } = make({
      tx: {
        member: { id: 'mem-1', is_owner: false, status: 'active' },
        memberEnabled: null,
      },
    });

    await service.setMemberModule(owner, 'user-1', 'create_jobs', null);

    expect(queries.some((q) => q.text.includes('delete from'))).toBe(false);
    expect(
      queries.some((q) => q.text.includes('insert into public.audit_log')),
    ).toBe(false);
  });

  it('setting the value it already has is silent', async () => {
    const { service, queries } = make({
      tx: {
        member: { id: 'mem-1', is_owner: false, status: 'active' },
        memberEnabled: false,
      },
    });

    await service.setMemberModule(owner, 'user-1', 'payslips', false);

    expect(
      queries.some((q) =>
        q.text.includes('insert into public.membership_app_modules'),
      ),
    ).toBe(false);
    expect(
      queries.some((q) => q.text.includes('insert into public.audit_log')),
    ).toBe(false);
  });

  it('a removed membership is a 404 and writes nothing', async () => {
    const { service, queries } = make({
      tx: { member: { id: 'mem-1', is_owner: false, status: 'removed' } },
    });

    await expect(
      service.setMemberModule(owner, 'user-1', 'payslips', false),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(queries).toHaveLength(1);
  });

  it('the company owner is refused with NOT_AN_EMPLOYEE and writes nothing', async () => {
    const { service, queries } = make({
      tx: { member: { id: 'mem-1', is_owner: true, status: 'active' } },
    });

    const error = await service
      .setMemberModule(owner, 'user-1', 'payslips', false)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toMatchObject({
      error_code: ErrorCode.NOT_AN_EMPLOYEE,
    });
    expect(queries).toHaveLength(1);
  });

  it('invited and deactivated people stay configurable', async () => {
    for (const status of ['invited', 'deactivated']) {
      const { service, queries } = make({
        tx: { member: { id: 'mem-1', is_owner: false, status } },
      });
      await expect(
        service.setMemberModule(owner, 'user-1', 'payslips', false),
      ).resolves.toEqual({ moduleKey: 'payslips', enabled: false });
      expect(
        queries.some((q) =>
          q.text.includes('insert into public.membership_app_modules'),
        ),
      ).toBe(true);
    }
  });

  it('a failed audit insert fails the save', async () => {
    const { service } = make({
      tx: {
        member: { id: 'mem-1', is_owner: false, status: 'active' },
        auditRowCount: 0,
      },
    });

    await expect(
      service.setMemberModule(owner, 'user-1', 'payslips', false),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

describe('app-module DTOs', () => {
  const errors = async (dto: object, values: Record<string, unknown>) =>
    validate(plainToInstance(dto as never, values));

  it('accepts a known component and a boolean', async () => {
    await expect(
      errors(SetCompanyAppModuleDto, { moduleKey: 'payslips', enabled: false }),
    ).resolves.toHaveLength(0);
  });

  it('rejects an unknown component key', async () => {
    const result = await errors(SetCompanyAppModuleDto, {
      moduleKey: 'salary_slips',
      enabled: true,
    });
    expect(result).toHaveLength(1);
  });

  it('rejects a non-boolean value, and accepts null only for a person', async () => {
    expect(
      await errors(SetCompanyAppModuleDto, {
        moduleKey: 'payslips',
        enabled: 'no',
      }),
    ).toHaveLength(1);
    expect(
      await errors(SetMemberAppModuleDto, {
        moduleKey: 'payslips',
        enabled: null,
      }),
    ).toHaveLength(0);
    expect(
      await errors(SetMemberAppModuleDto, {
        moduleKey: 'payslips',
        enabled: 'no',
      }),
    ).toHaveLength(1);
  });

  it('rejects an omitted person value, and accepts an explicit null', async () => {
    expect(
      await errors(SetMemberAppModuleDto, { moduleKey: 'payslips' }),
    ).toHaveLength(1);
    expect(
      await errors(SetMemberAppModuleDto, {
        moduleKey: 'payslips',
        enabled: null,
      }),
    ).toHaveLength(0);
  });

  it('bounds the member list query', async () => {
    await expect(
      errors(AppModuleMembersQueryDto, { page: 0 }),
    ).resolves.toHaveLength(1);
    await expect(
      errors(AppModuleMembersQueryDto, { pageSize: 101 }),
    ).resolves.toHaveLength(1);
    await expect(
      errors(AppModuleMembersQueryDto, { q: 'x'.repeat(81) }),
    ).resolves.toHaveLength(1);
  });
});
