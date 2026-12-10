import { HttpException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import type { PayrollClock } from './payroll-clock.service';
import { SalaryRevisionsService } from './salary-revisions.service';
import { SalaryStructuresService } from './salary-structures.service';

jest.mock('../members/write-guard', () => ({
  assertMayEditPay: jest.fn().mockResolvedValue(undefined),
  assertSubjectWritable: jest.fn().mockResolvedValue(undefined),
}));

/**
 * The draft preview is the editor's running total: the gross a set of UNSAVED
 * lines pays, plus each line's own figure. The point of these specs is the
 * invariant — the preview and the saved revision's `monthlyGross` are one
 * number — so the fixture routes the preview, the save and the revision
 * report through one in-memory table and the same services.
 */

const BASIC_ID = '11111111-1111-4111-8111-111111111111';
const HRA_ID = '22222222-2222-4222-8222-222222222222';
const SPECIAL_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999';

interface Member {
  id: string;
  user_id: string;
  employee_code: string | null;
  users: { name: string };
}

const member: Member = {
  id: 'member-1',
  user_id: 'user-1',
  employee_code: 'EMP-001',
  users: { name: 'Divya Bhat' },
};

const library = () => [
  { id: BASIC_ID, name: 'Basic', is_basic: true, active: true },
  { id: HRA_ID, name: 'HRA', is_basic: false, active: true },
  { id: SPECIAL_ID, name: 'Special allowance', is_basic: false, active: true },
];

const companyAdmin: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function build(opts: { member?: Member | null; libraryRows?: unknown[] } = {}) {
  const structures: Array<Record<string, unknown>> = [];
  const writes: Array<Record<string, unknown>> = [];
  const eqCalls: Record<string, Array<[string, unknown]>> = {};

  const mkBuilder = (table: string) => {
    const b: Record<string, unknown> = {};
    let singleMode = false;
    let ordered = false;
    let upsertPayload: Record<string, unknown> | undefined;
    b['select'] = jest.fn(() => b);
    b['eq'] = jest.fn((column: string, value: unknown) => {
      (eqCalls[table] ??= []).push([column, value]);
      return b;
    });
    b['in'] = jest.fn(() => b);
    b['order'] = jest.fn(() => {
      ordered = true;
      return b;
    });
    b['range'] = jest.fn(() => b);
    b['maybeSingle'] = jest.fn(() => {
      singleMode = true;
      return b;
    });
    b['single'] = jest.fn(() => {
      singleMode = true;
      return b;
    });
    b['upsert'] = jest.fn((payload: Record<string, unknown>) => {
      upsertPayload = payload;
      return b;
    });
    b['then'] = (resolve: (value: unknown) => void) => {
      if (table === 'memberships') {
        const row = opts.member === undefined ? member : opts.member;
        resolve({
          data: singleMode ? row : row === null ? [] : [row],
          error: null,
        });
        return;
      }
      if (table === 'salary_components') {
        resolve({ data: opts.libraryRows ?? library(), error: null });
        return;
      }
      if (upsertPayload !== undefined) {
        const stored = {
          id: `struct-${structures.length + 1}`,
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-01T00:00:00Z',
          ...upsertPayload,
        };
        writes.push(stored);
        structures.push(stored);
        resolve({ data: stored, error: null });
        return;
      }
      if (ordered) {
        resolve({ data: structures, error: null });
        return;
      }
      // The identical-resave probe: no earlier revision of this date.
      resolve({ data: null, error: null });
    };
    return b;
  };

  const admin = {
    from: jest.fn((table: string) => mkBuilder(table)),
    rpc: jest.fn().mockResolvedValue({ data: null, error: null }),
  };
  const factory = {
    createAdmin: jest.fn(() => admin),
  } as unknown as jest.Mocked<SupabaseClientFactory>;
  const clock = {
    today: jest.fn(() => Promise.resolve('2026-12-01')),
  } as unknown as jest.Mocked<PayrollClock>;

  return {
    structures: new SalaryStructuresService(factory),
    revisions: new SalaryRevisionsService(factory, clock),
    writes,
    eqCalls,
  };
}

const amountLine = (componentId: string, amount: string) => ({
  componentId,
  amount,
});

const percentLine = (componentId: string, percent: number, baseId: string) => ({
  componentId,
  formula: {
    kind: 'percent-of',
    percent,
    of: { kind: 'component', componentId: baseId },
  },
});

async function httpError(promise: Promise<unknown>) {
  try {
    await promise;
    throw new Error('expected the draft to be refused');
  } catch (e) {
    const http = e as HttpException;
    return {
      status: http.getStatus(),
      body: http.getResponse() as Record<string, unknown>,
    };
  }
}

describe('SalaryStructuresService.preview — the draft structure’s running total', () => {
  it('prints the same monthly gross the saved revision reports, to the paisa', async () => {
    // Three lines that make round-once and round-each-then-add disagree:
    // 33.33% of 1,000.01 is 333.303333, so the lines print 333.30 each and
    // their printed sum is 1,666.61, while the gross is 1,666.62.
    const t = build();
    const draft = {
      lines: [
        amountLine(BASIC_ID, '1000.01'),
        percentLine(HRA_ID, 33.33, BASIC_ID),
        percentLine(SPECIAL_ID, 33.33, BASIC_ID),
      ],
    };

    const preview = await t.structures.preview(companyAdmin, 'user-1', draft);
    await t.structures.save(companyAdmin, 'user-1', {
      effectiveFrom: '2026-12-01',
      lines: draft.lines,
    });
    const report = await t.revisions.report(companyAdmin, '2026-12');

    expect(preview.monthlyGross).toBe('1666.62');
    expect(preview.lines.map((line) => line.computedAmount)).toEqual([
      '1000.01',
      '333.30',
      '333.30',
    ]);
    expect(t.writes).toHaveLength(1);
    expect(report.rows[0].monthlyGross).toBe(preview.monthlyGross);
  });

  it('resolves a percentage against its base and a flat adjustment on top', async () => {
    const t = build();

    const preview = await t.structures.preview(companyAdmin, 'user-1', {
      lines: [
        amountLine(BASIC_ID, '20000.00'),
        percentLine(HRA_ID, 40, BASIC_ID),
        {
          componentId: SPECIAL_ID,
          formula: {
            kind: 'binary',
            op: '+',
            left: {
              kind: 'percent-of',
              percent: 10,
              of: { kind: 'component', componentId: BASIC_ID },
            },
            right: { kind: 'const', value: 500 },
          },
        },
      ],
    });

    expect(preview.lines).toEqual([
      {
        componentId: BASIC_ID,
        componentName: 'Basic',
        computedAmount: '20000.00',
      },
      { componentId: HRA_ID, componentName: 'HRA', computedAmount: '8000.00' },
      {
        componentId: SPECIAL_ID,
        componentName: 'Special allowance',
        computedAmount: '2500.00',
      },
    ]);
    expect(preview.monthlyGross).toBe('30500.00');
    expect(t.writes).toHaveLength(0);
  });

  it('prices a draft that does not include the basic component yet', async () => {
    // The editor shows a total while the owner is still adding lines; the
    // save is where "every structure must include Basic" is enforced.
    const t = build();

    const preview = await t.structures.preview(companyAdmin, 'user-1', {
      lines: [amountLine(HRA_ID, '8000.00')],
    });

    expect(preview.monthlyGross).toBe('8000.00');
  });

  describe('refuses an incomplete draft instead of pricing it as ₹0.00', () => {
    it.each([
      [
        'a line with no amount and no formula',
        { componentId: HRA_ID },
        'exactly one of an amount or a formula',
      ],
      ['an empty amount box', amountLine(HRA_ID, ''), '₹0 or more'],
      [
        'an amount sent as a number',
        { componentId: HRA_ID, amount: 20000 },
        '₹0 or more',
      ],
      [
        'a percentage with no base chosen',
        {
          componentId: HRA_ID,
          formula: {
            kind: 'percent-of',
            percent: 40,
            of: { kind: 'component', componentId: '' },
          },
        },
        'formula is not valid',
      ],
      [
        'a base that has no line in the draft',
        percentLine(HRA_ID, 40, OTHER_TENANT_ID),
        'no line in this salary structure',
      ],
      [
        'a percentage sent as text',
        {
          componentId: HRA_ID,
          formula: {
            kind: 'percent-of',
            percent: '40',
            of: { kind: 'component', componentId: BASIC_ID },
          },
        },
        'formula is not valid',
      ],
    ])('%s', async (_name, broken, text) => {
      const t = build();
      const lines = [amountLine(BASIC_ID, '20000.00'), broken];

      const refused = await httpError(
        t.structures.preview(companyAdmin, 'user-1', { lines }),
      );

      expect(refused.status).toBe(422);
      expect(String(refused.body['message'])).toContain(text);
    });

    it('prices an empty line list as zero instead of refusing it', async () => {
      // The editor passes through "no lines" when the owner deletes the last
      // one; the save's at-least-one rule is not a preview rule.
      const t = build();
      await expect(
        t.structures.preview(companyAdmin, 'user-1', { lines: [] }),
      ).resolves.toEqual({ monthlyGross: '0.00', lines: [] });
    });
  });

  it('prices only this company’s components, never another tenant’s', async () => {
    const t = build();

    await t.structures.preview(companyAdmin, 'user-1', {
      lines: [amountLine(BASIC_ID, '20000.00')],
    });
    // tenant-B's component id is real, but it is not in tenant-A's library —
    // the same line the save would reject, so no cross-tenant pay leaks.
    const refused = await httpError(
      t.structures.preview(companyAdmin, 'user-1', {
        lines: [
          amountLine(BASIC_ID, '20000.00'),
          amountLine(OTHER_TENANT_ID, '5000.00'),
        ],
      }),
    );

    expect(t.eqCalls['salary_components']).toContainEqual([
      'tenant_id',
      'tenant-A',
    ]);
    expect(t.eqCalls['memberships']).toContainEqual(['tenant_id', 'tenant-A']);
    expect(refused.status).toBe(422);
    expect(String(refused.body['message'])).toContain(
      'not in your company library',
    );
  });

  it('answers 404 when the person is not a member of this company', async () => {
    const t = build({ member: null });

    const refused = await httpError(
      t.structures.preview(companyAdmin, 'outsider-1', {
        lines: [amountLine(BASIC_ID, '20000.00')],
      }),
    );

    expect(refused.status).toBe(404);
    expect(t.writes).toHaveLength(0);
  });
});
