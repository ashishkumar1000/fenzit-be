import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollEsiMcExportService } from './esi-mc-export.service';

/** MC export build: validation, paging, chunking, 404/422/500 paths. */
const TENANT = 'tenant-1';
const MONTH = '2026-10';
const adminUser: RequestUser = {
  userId: 'admin-1',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};
const noTenantUser = { ...adminUser, tenantId: null } as unknown as RequestUser;

interface QueryResult {
  data: unknown;
  error: unknown;
}

const slipRow = (over: Record<string, unknown> = {}) => ({
  membership_id: 'm1',
  employee_name: 'Asha Rao',
  paid_days: '30',
  esi_wages: '20000.00',
  ...over,
});

function thenable<T extends object>(chain: T, result: () => QueryResult) {
  (chain as Record<string, unknown>)['then'] = (
    resolve: (v: unknown) => unknown,
    reject: (e: unknown) => unknown,
  ) => Promise.resolve().then(result).then(resolve, reject);
  return chain;
}

function chain(result: () => QueryResult) {
  const b: Record<string, jest.Mock> = {};
  for (const m of ['select', 'eq', 'order', 'in']) {
    b[m] = jest.fn(() => b);
  }
  return thenable(b, result);
}

function setup(opts: {
  pages?: QueryResult[];
  memberships?: (ids: string[]) => QueryResult;
  exclusions?: (ids: string[]) => QueryResult;
}) {
  const rangeCalls: Array<[number, number]> = [];
  const membershipInCalls: string[][] = [];
  const exclusionInCalls: string[][] = [];
  const payslipEq: Array<[string, unknown]> = [];
  const payslipOrder: Array<[string, unknown]> = [];
  const membershipEq: Array<[string, unknown]> = [];
  const exclusionEq: Array<[string, unknown]> = [];
  const tables: string[] = [];
  let pageIndex = 0;
  const pages = opts.pages ?? [{ data: [], error: null }];

  const payslips = chain(() => ({ data: null, error: null }));
  payslips['select'] = jest.fn((cols: string) => {
    if (cols !== 'membership_id, employee_name, paid_days, esi_wages') {
      throw new Error(`unexpected payslip select ${cols}`);
    }
    return payslips;
  });
  payslips['order'] = jest.fn((col: string, order: unknown) => {
    payslipOrder.push([col, order]);
    return payslips;
  });
  payslips['eq'] = jest.fn((col: string, val: unknown) => {
    payslipEq.push([col, val]);
    return payslips;
  });
  payslips['range'] = jest.fn((from: number, to: number) => {
    rangeCalls.push([from, to]);
    const page = pages[pageIndex] ?? { data: [], error: null };
    pageIndex += 1;
    return thenable({}, () => page);
  });

  const memberships = chain(() => ({ data: null, error: null }));
  memberships['eq'] = jest.fn((col: string, val: unknown) => {
    membershipEq.push([col, val]);
    return memberships;
  });
  memberships['in'] = jest.fn((col: string, ids: string[]) => {
    if (col !== 'id') throw new Error(`unexpected memberships in ${col}`);
    membershipInCalls.push(ids);
    const result = opts.memberships
      ? opts.memberships(ids)
      : { data: [{ id: 'm1', esi_number: '5500000001' }], error: null };
    return chain(() => result);
  });

  const exclusions = chain(() => ({ data: null, error: null }));
  exclusions['eq'] = jest.fn((col: string, val: unknown) => {
    exclusionEq.push([col, val]);
    return exclusions;
  });
  exclusions['in'] = jest.fn((col: string, ids: string[]) => {
    if (col !== 'membership_id') {
      throw new Error(`unexpected exclusions in ${col}`);
    }
    exclusionInCalls.push(ids);
    const result = opts.exclusions
      ? opts.exclusions(ids)
      : { data: [], error: null };
    return chain(() => result);
  });

  const from = jest.fn((table: string) => {
    tables.push(table);
    if (table === 'payroll_payslips') return payslips;
    if (table === 'memberships') return memberships;
    if (table === 'payroll_esi_exclusions') return exclusions;
    throw new Error(`unexpected table ${table}`);
  });
  const factory = { createAdmin: jest.fn(() => ({ from })) };
  const service = new PayrollEsiMcExportService(factory as never);
  return {
    service,
    rangeCalls,
    membershipInCalls,
    exclusionInCalls,
    payslipEq,
    payslipOrder,
    membershipEq,
    exclusionEq,
    tables,
  };
}

describe('PayrollEsiMcExportService.build', () => {
  it('refuses a caller without a company or a malformed month before any read', async () => {
    const noCompany = setup({});
    await expect(
      noCompany.service.build(noTenantUser, MONTH),
    ).rejects.toMatchObject({
      status: 400,
      response: { error_code: ErrorCode.VALIDATION_ERROR },
    });
    expect(noCompany.tables).toEqual([]);

    const badMonth = setup({});
    for (const month of ['2026-13', '2026-1', '', '202610']) {
      await expect(
        badMonth.service.build(adminUser, month),
      ).rejects.toMatchObject({
        status: 422,
        response: { error_code: ErrorCode.VALIDATION_ERROR },
      });
    }
    expect(badMonth.tables).toEqual([]);
  });

  it('answers 404 when the month has no payslips at all', async () => {
    const { service } = setup({ pages: [{ data: [], error: null }] });
    await expect(service.build(adminUser, MONTH)).rejects.toMatchObject({
      status: 404,
      response: {
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: expect.stringContaining(
          `No payslips exist for ${MONTH} — run payroll for ${MONTH} first`,
        ),
      },
    });
  });

  it('turns a failed payslip read into a 500 without leaking DB text', async () => {
    const { service } = setup({
      pages: [{ data: null, error: { message: 'db down' } }],
    });
    await expect(service.build(adminUser, MONTH)).rejects.toMatchObject({
      status: 500,
      response: {
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to build the ESIC file',
      },
    });
  });

  it('pages through the whole month using the returned page size', async () => {
    const first = Array.from({ length: 1000 }, () => slipRow());
    const second = [slipRow({ membership_id: 'm2' })];
    const { service, rangeCalls } = setup({
      pages: [
        { data: first, error: null },
        { data: second, error: null },
      ],
      memberships: (ids) => ({
        data: ids.map((id) => ({ id, esi_number: '5500000001' })),
        error: null,
      }),
    });
    const out = await service.build(adminUser, MONTH);
    expect(rangeCalls).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
    expect(out.rows).toBe(1001);
    expect(out.warnings[0]).toContain('1001 people');
    expect(out.filename).toBe(`esic-mc-${MONTH}.xls`);
  });

  it('chunks membership and exclusion lookups at 100 ids', async () => {
    const slips = Array.from({ length: 101 }, () => slipRow());
    const {
      service,
      membershipInCalls,
      exclusionInCalls,
      payslipEq,
      payslipOrder,
      membershipEq,
      exclusionEq,
    } = setup({
      pages: [{ data: slips, error: null }],
    });
    const out = await service.build(adminUser, MONTH);
    expect(out.rows).toBe(101);
    expect(membershipInCalls.map((ids) => ids.length)).toEqual([100, 1]);
    expect(exclusionInCalls.map((ids) => ids.length)).toEqual([100, 1]);
    expect(payslipEq).toEqual(
      expect.arrayContaining([
        ['tenant_id', TENANT],
        ['salary_period', MONTH],
      ]),
    );
    expect(payslipOrder).toEqual([
      ['slip_number', { ascending: true }],
      ['id', { ascending: true }],
    ]);
    expect(membershipEq).toEqual(
      expect.arrayContaining([['tenant_id', TENANT]]),
    );
    expect(exclusionEq).toEqual(
      expect.arrayContaining([
        ['tenant_id', TENANT],
        ['excluded', true],
      ]),
    );
  });

  it.each([
    [
      'membership',
      {
        memberships: () => ({ data: null, error: { message: 'members down' } }),
      },
    ],
    [
      'exclusion',
      { exclusions: () => ({ data: null, error: { message: 'exc down' } }) },
    ],
  ] as Array<[string, Parameters<typeof setup>[0]]>)(
    'turns a failed %s lookup into a 500',
    async (_label, opts) => {
      const { service } = setup({
        pages: [{ data: [slipRow()], error: null }],
        ...opts,
      });
      await expect(service.build(adminUser, MONTH)).rejects.toMatchObject({
        status: 500,
        response: { message: 'Failed to build the ESIC file' },
      });
    },
  );

  it.each([
    [
      slipRow({ membership_id: 'm9', employee_name: 'Bad IP' }),
      { data: [{ id: 'm9', esi_number: '12345' }], error: null },
      `No one is insured under ESI in ${MONTH}, so there is nothing to upload. Left out — ESI number is not 10 digits: Bad IP`,
    ],
    [
      slipRow({ esi_wages: '0.00' }),
      undefined,
      `No one is insured under ESI in ${MONTH}, so there is nothing to upload`,
    ],
  ] as Array<[ReturnType<typeof slipRow>, QueryResult | undefined, string]>)(
    'answers 422 when nobody is insured: %p',
    async (slip, memberships, message) => {
      const { service } = setup({
        pages: [{ data: [slip], error: null }],
        memberships: memberships ? () => memberships : undefined,
      });
      await expect(service.build(adminUser, MONTH)).rejects.toMatchObject({
        status: 422,
        response: {
          error_code: ErrorCode.VALIDATION_ERROR,
          message,
        },
      });
    },
  );
});
