import { HttpException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import type { PayrollClock } from './payroll-clock.service';
import { SalaryRevisionsService } from './salary-revisions.service';

/**
 * The company-wide revision report reads three tables (structures,
 * memberships, components) and does pure arithmetic over the stored lines.
 * The stand-in answers by table; every rule the report states gets a case:
 * month filtering, the replaced revision, a first salary, an unreadable
 * structure, and the month gate.
 */

const BASIC_ID = '11111111-1111-4111-8111-111111111111';
const HRA_ID = '22222222-2222-4222-8222-222222222222';

const companyAdmin: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

interface Fixtures {
  structures?: Array<Record<string, unknown>>;
  members?: Array<Record<string, unknown>>;
  components?: Array<Record<string, unknown>>;
  structureError?: { message: string } | null;
  memberError?: { message: string } | null;
  componentError?: { message: string } | null;
}

function build(fixtures: Fixtures = {}) {
  const reads: string[] = [];
  const eqCalls: Record<string, Array<[string, unknown]>> = {};
  const stats = { pagesRead: 0 };
  const mkBuilder = (table: string) => {
    const b: Record<string, unknown> = {};
    let range: [number, number] | null = null;
    b['select'] = jest.fn(() => b);
    b['eq'] = jest.fn((column: string, value: unknown) => {
      (eqCalls[table] ??= []).push([column, value]);
      return b;
    });
    b['order'] = jest.fn(() => b);
    b['in'] = jest.fn(() => b);
    b['range'] = jest.fn((from: number, to: number) => {
      range = [from, to];
      return b;
    });
    b['then'] = (resolve: (v: unknown) => void) => {
      reads.push(table);
      if (table === 'salary_structures') {
        const rows = fixtures.structures ?? [];
        if (range !== null) stats.pagesRead += 1;
        resolve({
          data: range === null ? rows : rows.slice(range[0], range[1] + 1),
          error: fixtures.structureError ?? null,
        });
        return;
      }
      if (table === 'memberships') {
        resolve({
          data: fixtures.members ?? [],
          error: fixtures.memberError ?? null,
        });
        return;
      }
      resolve({
        data: fixtures.components ?? [],
        error: fixtures.componentError ?? null,
      });
    };
    return b;
  };
  const factory = {
    createAdmin: jest.fn(() => ({
      from: jest.fn((table: string) => mkBuilder(table)),
    })),
  } as unknown as jest.Mocked<SupabaseClientFactory>;
  const clockToday = jest.fn(() => Promise.resolve('2026-12-09'));
  const clock = { today: clockToday } as unknown as jest.Mocked<PayrollClock>;
  return {
    service: new SalaryRevisionsService(factory, clock),
    clockToday,
    reads,
    eqCalls,
    stats,
  };
}

const amountLine = (componentId: string, amount: string) => ({
  componentId,
  amount,
});

const formulaLine = (
  componentId: string,
  percent: number,
  ofComponentId: string,
) => ({
  componentId,
  formula: {
    kind: 'percent-of',
    percent,
    of: { kind: 'component', componentId: ofComponentId },
  },
});

const structure = (
  membershipId: string,
  effectiveFrom: string,
  lines: Array<Record<string, unknown>>,
) => ({
  membership_id: membershipId,
  effective_from: effectiveFrom,
  lines,
});

const member = (id: string, name: string, code: string | null = null) => ({
  id,
  user_id: `user-${id}`,
  employee_code: code,
  users: { name },
});

const components = [
  { id: BASIC_ID, name: 'Basic salary' },
  { id: HRA_ID, name: 'House rent allowance' },
];

async function httpError(promise: Promise<unknown>) {
  try {
    await promise;
    throw new Error('expected the read to be refused');
  } catch (e) {
    const http = e as HttpException;
    return {
      status: http.getStatus(),
      body: http.getResponse() as Record<string, unknown>,
    };
  }
}

describe('SalaryRevisionsService — the company-wide revision report (CAP-2)', () => {
  it('lists a month’s revisions with the gross they bring and the gross they replace', async () => {
    const { service } = build({
      structures: [
        structure('m-1', '2026-09-01', [amountLine(BASIC_ID, '10000.00')]),
        structure('m-1', '2026-12-01', [
          amountLine(BASIC_ID, '20000.00'),
          formulaLine(HRA_ID, 40, BASIC_ID),
        ]),
      ],
      members: [member('m-1', 'Divya Bhat', 'EMP-071')],
      components,
    });

    const answer = await service.report(companyAdmin, '2026-12');

    expect(answer).toEqual({
      month: '2026-12',
      rows: [
        {
          userId: 'user-m-1',
          employeeName: 'Divya Bhat',
          employeeCode: 'EMP-071',
          effectiveFrom: '2026-12-01',
          monthlyGross: '28000.00',
          previousFrom: '2026-09-01',
          previousGross: '10000.00',
        },
      ],
    });
  });

  it('does not list a revision dated in another month, however close', async () => {
    const { service } = build({
      structures: [
        structure('m-1', '2026-11-01', [amountLine(BASIC_ID, '10000.00')]),
      ],
      members: [member('m-1', 'Divya Bhat')],
      components,
    });

    expect((await service.report(companyAdmin, '2026-12')).rows).toEqual([]);
  });

  it('reports a first salary with no previous row', async () => {
    const { service } = build({
      structures: [
        structure('m-1', '2026-12-01', [amountLine(BASIC_ID, '9000.00')]),
      ],
      members: [member('m-1', 'Divya Bhat')],
      components,
    });

    const [row] = (await service.report(companyAdmin, '2026-12')).rows;
    expect(row.previousFrom).toBeNull();
    expect(row.previousGross).toBeNull();
    expect(row.monthlyGross).toBe('9000.00');
  });

  it('defaults to the company’s current month', async () => {
    const { service, clockToday } = build({
      structures: [
        structure('m-1', '2026-12-01', [amountLine(BASIC_ID, '9000.00')]),
      ],
      members: [member('m-1', 'Divya Bhat')],
      components,
    });

    const answer = await service.report(companyAdmin);
    expect(clockToday).toHaveBeenCalledWith('tenant-A');
    expect(answer.month).toBe('2026-12');
    expect(answer.rows).toHaveLength(1);
  });

  it('refuses a malformed month before reading anything, clock included', async () => {
    const { service, reads, clockToday } = build();

    const refused = await httpError(service.report(companyAdmin, 'Dec-2026'));

    expect(refused.status).toBe(422);
    expect(refused.body.message).toMatch(/YYYY-MM/);
    expect(reads).toEqual([]);
    expect(clockToday).not.toHaveBeenCalled();
  });

  it('scopes every read to the caller’s own company', async () => {
    const { service, eqCalls } = build({
      structures: [
        structure('m-1', '2026-12-01', [amountLine(BASIC_ID, '9000.00')]),
      ],
      members: [member('m-1', 'Divya Bhat')],
      components,
    });

    await service.report(companyAdmin, '2026-12');

    for (const table of [
      'salary_structures',
      'memberships',
      'salary_components',
    ]) {
      expect(eqCalls[table]).toContainEqual(['tenant_id', 'tenant-A']);
    }
  });

  it('reads every page of the structure table, so a long list is never cut short', async () => {
    // One page of rows from an earlier month, then the December revision
    // that must still be found on the second page.
    const many = Array.from({ length: 1000 }, (_, i) =>
      structure(`m-old-${i}`, '2026-11-01', [amountLine(BASIC_ID, '1000.00')]),
    );
    many.push(
      structure('m-1', '2026-12-01', [amountLine(BASIC_ID, '9000.00')]),
    );
    const { service, stats } = build({
      structures: many,
      members: [member('m-1', 'Divya Bhat')],
      components,
    });

    const answer = await service.report(companyAdmin, '2026-12');

    expect(answer.rows).toHaveLength(1);
    expect(stats.pagesRead).toBe(2);
  });

  it('does not count an unreadable amount as zero', async () => {
    const { service } = build({
      structures: [
        structure('m-1', '2026-12-01', [
          amountLine(BASIC_ID, '9000.00'),
          { componentId: HRA_ID, amount: null },
        ]),
      ],
      members: [member('m-1', 'Divya Bhat')],
      components,
    });

    const [row] = (await service.report(companyAdmin, '2026-12')).rows;
    expect(row.monthlyGross).toBeNull();
  });

  it('lists a structure that no longer evaluates with a null gross, never a guessed number', async () => {
    const { service } = build({
      structures: [
        structure('m-1', '2026-12-01', [
          amountLine(BASIC_ID, '9000.00'),
          // The base was deleted from the library: the stored line cannot
          // resolve, and the report must say so instead of summing 9,000.
          formulaLine(HRA_ID, 40, 'deleted-component'),
        ]),
      ],
      members: [member('m-1', 'Divya Bhat')],
      components,
    });

    const [row] = (await service.report(companyAdmin, '2026-12')).rows;
    expect(row.monthlyGross).toBeNull();
  });

  it('puts two revisions in one month in date order and keeps each one’s own predecessor', async () => {
    const { service } = build({
      structures: [
        structure('m-1', '2026-01-01', [amountLine(BASIC_ID, '10000.00')]),
        structure('m-1', '2026-12-01', [amountLine(BASIC_ID, '20000.00')]),
        structure('m-1', '2026-12-15', [amountLine(BASIC_ID, '25000.00')]),
        structure('m-2', '2026-12-01', [amountLine(BASIC_ID, '8000.00')]),
      ],
      members: [member('m-1', 'Divya Bhat'), member('m-2', 'Amit Rao')],
      components,
    });

    const rows = (await service.report(companyAdmin, '2026-12')).rows;
    expect(rows.map((r) => [r.employeeName, r.effectiveFrom])).toEqual([
      ['Amit Rao', '2026-12-01'],
      ['Divya Bhat', '2026-12-01'],
      ['Divya Bhat', '2026-12-15'],
    ]);
    expect(rows[2].previousFrom).toBe('2026-12-01');
    expect(rows[2].previousGross).toBe('20000.00');
  });

  it('fails loudly when the member names cannot be read', async () => {
    const { service } = build({
      structures: [
        structure('m-1', '2026-12-01', [amountLine(BASIC_ID, '9000.00')]),
      ],
      memberError: { message: 'boom' },
    });

    const refused = await httpError(service.report(companyAdmin, '2026-12'));
    expect(refused.status).toBe(500);
  });

  it('fails loudly when the component library cannot be read', async () => {
    const { service } = build({
      structures: [
        structure('m-1', '2026-12-01', [amountLine(BASIC_ID, '9000.00')]),
      ],
      members: [member('m-1', 'Divya Bhat')],
      componentError: { message: 'boom' },
    });

    const refused = await httpError(service.report(companyAdmin, '2026-12'));
    expect(refused.status).toBe(500);
  });

  it('fails loudly when the structures cannot be read', async () => {
    const { service } = build({ structureError: { message: 'boom' } });

    const refused = await httpError(service.report(companyAdmin, '2026-12'));
    expect(refused.status).toBe(500);
  });
});
