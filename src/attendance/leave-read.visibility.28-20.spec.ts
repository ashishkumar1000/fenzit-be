import type { PoolClient } from 'pg';
import { HttpException, HttpStatus } from '@nestjs/common';
import { Role } from '../common/enums/role.enum';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { TENANT, company, type Row } from '../members/tree-fixture-spec';
import { LeaveReadService } from './leave-read.service';

/**
 * Plan 28-20 leave inbox visibility, as a tester. Requirement: an admin's or
 * viewer's request is seen only by its resolved approver (nearest ACTIVE
 * manager that is not the filer, else the owner), the owner, platform staff,
 * and the requester. A hidden request answers like a missing one on every
 * read (list, counts, coverage, revoke preview) with no existence leak.
 * Employee subjects keep today's visibility. The cancel preview is the
 * requester's own and is unaffected.
 *
 * Tree (tree-fixture-spec): owner > a1, a2 (admins) ; a1 > e1 (employee) ;
 * e1 > a3 (admin), v1 (viewer) ; a3 > e2 (employee).
 */
const mockListLeaveRequests = jest.fn();
const mockCountLeaveRequestsByStatus = jest.fn();
const mockCountActiveEmployees = jest.fn();
const mockFindRequestWithDays = jest.fn();
const mockFindOfficeAssignment = jest.fn();
const mockFindAvailableColleagues = jest.fn();
const mockFindDaysForRequests = jest.fn();
const mockReadPageSpanFacts = jest.fn();
const mockFindOfficeNames = jest.fn();
const mockTenantToday = jest.fn();

jest.mock('./leave.repository', () => ({
  ...jest.requireActual('./leave.repository'),
  listLeaveRequests: (...a: unknown[]) => mockListLeaveRequests(...a),
  countLeaveRequestsByStatus: (...a: unknown[]) =>
    mockCountLeaveRequestsByStatus(...a),
  countActiveEmployees: (...a: unknown[]) => mockCountActiveEmployees(...a),
  findRequestWithDays: (...a: unknown[]) => mockFindRequestWithDays(...a),
  findOfficeAssignment: (...a: unknown[]) => mockFindOfficeAssignment(...a),
  findAvailableColleagues: (...a: unknown[]) =>
    mockFindAvailableColleagues(...a),
  findDaysForRequests: (...a: unknown[]) => mockFindDaysForRequests(...a),
  readPageSpanFacts: (...a: unknown[]) => mockReadPageSpanFacts(...a),
  findOfficeNames: (...a: unknown[]) => mockFindOfficeNames(...a),
}));
jest.mock('./enrolments.repository', () => ({
  ...jest.requireActual('./enrolments.repository'),
  tenantToday: (...a: unknown[]) => mockTenantToday(...a),
}));

const REQ_ID = '33333333-3333-4333-8333-333333333333';
const REACHED = new Error('passed the visibility gate');

interface Req {
  employee_id: string;
  created_by: string;
}

function user(
  userId: string,
  role = Role.COMPANY_ADMIN,
  platformAdmin = false,
) {
  return {
    userId,
    tenantId: TENANT,
    role,
    platformAdmin,
    rawJwt: 'jwt',
  } as RequestUser;
}
const admin = (id: string) => user(id);
const employee = (id: string) => user(id, Role.EMPLOYEE);

/** A pg client serving the tree, the (employee, filer) pair read over the
 *  seeded requests, and the manager subtree walk. */
function world(rows: Row[], requests: Req[], subtree: string[] = []) {
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    if (sql.includes('with recursive down')) {
      return Promise.resolve({
        rows: subtree.map((user_id) => ({ user_id })),
      });
    }
    if (sql.includes('from public.memberships m')) {
      return Promise.resolve({ rows });
    }
    if (sql.includes('select distinct employee_id, created_by')) {
      const wanted = new Set((params[1] as string[]).map((s) => s));
      const seen = new Set<string>();
      const out = requests
        .filter((r) => wanted.has(r.employee_id))
        .filter((r) => {
          const k = `${r.employee_id}|${r.created_by}`;
          return seen.has(k) ? false : (seen.add(k), true);
        });
      return Promise.resolve({ rows: out });
    }
    return Promise.resolve({ rows: [] });
  });
  const tx = { query } as unknown as PoolClient;
  const pool = {
    withTransaction: <T>(work: (c: PoolClient) => Promise<T>) => work(tx),
  };
  const service = new LeaveReadService(
    pool as unknown as PgPoolFactory,
    {
      presignReadUrl: () => Promise.resolve('https://signed.example/x'),
    } as never,
  );
  return { service, query };
}

const hiddenArg = () =>
  (
    mockListLeaveRequests.mock.calls.at(-1)?.[1] as {
      hiddenPairs?: { employeeIds: string[]; createdBy: string[] };
    }
  ).hiddenPairs;
const summaryArg = () =>
  mockCountLeaveRequestsByStatus.mock.calls.at(-1)?.[2] as
    { employeeIds: string[]; createdBy: string[] } | undefined;

async function notFound(p: Promise<unknown>) {
  const e = (await p.catch((x: unknown) => x)) as HttpException;
  expect(e).toBeInstanceOf(HttpException);
  expect(e.getStatus()).toBe(HttpStatus.NOT_FOUND);
  return e.getResponse() as { error_code: string; message: string };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockListLeaveRequests.mockResolvedValue([]);
  mockFindDaysForRequests.mockResolvedValue(new Map());
  mockReadPageSpanFacts.mockResolvedValue(new Map());
  mockFindOfficeNames.mockResolvedValue(new Map());
  mockCountActiveEmployees.mockResolvedValue(0);
  mockCountLeaveRequestsByStatus.mockResolvedValue({});
  mockFindOfficeAssignment.mockResolvedValue(null);
  mockFindAvailableColleagues.mockResolvedValue([]);
  mockTenantToday.mockResolvedValue('2026-12-05');
});

// a3's own request (admin subject, filed by themself) and a viewer's.
const A3_REQ: Req = { employee_id: 'a3', created_by: 'a3' };
const V1_REQ: Req = { employee_id: 'v1', created_by: 'v1' };
const E2_REQ: Req = { employee_id: 'e2', created_by: 'e2' };
const ALL = [A3_REQ, V1_REQ, E2_REQ];
const E1_TEAM = ['e1', 'a3', 'v1', 'e2'];

describe('list: who is shown which tracked pair', () => {
  it.each([
    ['an unrelated admin', admin('a2'), true],
    [
      'the admin above the nearest manager (not the approver)',
      admin('a1'),
      true,
    ],
    ['the nearest active manager', employee('e1'), false],
    ['the owner', admin('owner'), false],
    ['the requester themself', admin('a3'), true /* v1 hidden, own shown */],
    ['platform staff', user('staff', Role.COMPANY_ADMIN, true), false],
  ])('%s', async (_n, caller, hidesSomething) => {
    const { service } = world(company(), ALL, E1_TEAM);
    await service.listForOwner(caller, {});
    const h = hiddenArg();
    if (!hidesSomething) return expect(h).toBeUndefined();
    expect(h).toBeDefined();
    const pairs = h!.employeeIds.map((e, i) => `${e}|${h!.createdBy[i]}`);
    // employee subjects are never hidden, whoever asks
    expect(pairs.some((p) => p.startsWith('e2|'))).toBe(false);
    // the caller's own request is never hidden from them
    expect(pairs).not.toContain(`${caller.userId}|${caller.userId}`);
  });

  it('an unrelated admin has a3 and v1 hidden, nothing else', async () => {
    const { service } = world(company(), ALL);
    await service.listForOwner(admin('a2'), {});
    const h = hiddenArg()!;
    expect(
      h.employeeIds.map((e, i) => `${e}|${h.createdBy[i]}`).sort(),
    ).toEqual(['a3|a3', 'v1|v1']);
  });

  it('the nearest manager sees both a3 and v1 (both sit directly under e1)', async () => {
    const { service } = world(company(), ALL, E1_TEAM);
    await service.listForOwner(employee('e1'), {});
    expect(hiddenArg()).toBeUndefined();
  });

  it('a3 sees their own request but not their peer viewer v1', async () => {
    const { service } = world(company(), ALL);
    await service.listForOwner(admin('a3'), {});
    const h = hiddenArg()!;
    expect(h.employeeIds).toEqual(['v1']);
  });

  it('an inactive nearest manager is skipped: the next active one above sees it', async () => {
    const rows = company({ e1: { status: 'removed' } });
    const a1 = world(rows, [A3_REQ]);
    await a1.service.listForOwner(admin('a1'), {});
    expect(hiddenArg()).toBeUndefined();
    const a2 = world(rows, [A3_REQ]);
    await a2.service.listForOwner(admin('a2'), {});
    expect(hiddenArg()).toBeDefined();
  });

  it('a disabled nearest manager is skipped as well', async () => {
    const rows = company({ e1: { disabled: true } });
    const w = world(rows, [A3_REQ]);
    await w.service.listForOwner(admin('a1'), {});
    expect(hiddenArg()).toBeUndefined();
  });

  it('a request filed on someone’s behalf routes without the filer', async () => {
    // v1 filed by e1: the walk skips e1, so a1 is the approver, not e1.
    const filed: Req = { employee_id: 'v1', created_by: 'e1' };
    const forA1 = world(company(), [filed]);
    await forA1.service.listForOwner(admin('a1'), {});
    expect(hiddenArg()).toBeUndefined();
    const forA2 = world(company(), [filed]);
    await forA2.service.listForOwner(admin('a2'), {});
    expect(hiddenArg()).toEqual({ employeeIds: ['v1'], createdBy: ['e1'] });
  });

  it('the same subject filed by two different filers is judged per pair', async () => {
    const reqs: Req[] = [
      { employee_id: 'v1', created_by: 'v1' },
      { employee_id: 'v1', created_by: 'e1' },
    ];
    const { service } = world(company(), reqs, E1_TEAM);
    await service.listForOwner(employee('e1'), {});
    // e1 approves v1's own filing and sees the one e1 filed themself.
    expect(hiddenArg()).toBeUndefined();
    // A caller who is neither approver nor filer is hidden from both pairs.
    const other = world(company(), reqs);
    await other.service.listForOwner(admin('a2'), {});
    expect(hiddenArg()).toEqual({
      employeeIds: ['v1', 'v1'],
      createdBy: ['v1', 'e1'],
    });
  });

  // Requirement (owner, 28-20 review): whoever filed an on-behalf request
  // always sees their own filing, even though the walk skips them as approver.
  // The earlier test pinned "filer cannot see"; it was wrong about the
  // requirement, not the code.
  describe('the filer of an on-behalf request sees their own filing', () => {
    const FILED: Req = { employee_id: 'v1', created_by: 'e1' };

    it('list: not hidden from the filer, hidden from an unrelated admin', async () => {
      const mine = world(company(), [FILED], E1_TEAM);
      await mine.service.listForOwner(employee('e1'), {});
      expect(hiddenArg()).toBeUndefined();
      const other = world(company(), [FILED]);
      await other.service.listForOwner(admin('a2'), {});
      expect(hiddenArg()).toEqual({ employeeIds: ['v1'], createdBy: ['e1'] });
    });

    it('filer id case is not significant', async () => {
      const { service } = world(company(), [FILED], E1_TEAM);
      await service.listForOwner(employee('E1'), {});
      expect(hiddenArg()).toBeUndefined();
    });

    it('summary counts do not hide it from the filer', async () => {
      const { service } = world(company(), [FILED]);
      await service.readSummary(employee('e1'));
      expect(summaryArg()).toBeUndefined();
    });
  });

  it('a viewer caller sees only their own request (summary counts)', async () => {
    const { service } = world(company(), ALL);
    await service.readSummary(user('v1', Role.VIEWER));
    expect(summaryArg()).toEqual({ employeeIds: ['a3'], createdBy: ['a3'] });
  });

  it('a viewer without reports is refused the list like any report-less member', async () => {
    const { service } = world(company(), ALL);
    await expect(
      service.listForOwner(user('v1', Role.VIEWER), {}),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('platform admin skips the check entirely (no pair probe)', async () => {
    const { service, query } = world(company(), ALL);
    await service.listForOwner(user('staff', Role.COMPANY_ADMIN, true), {});
    expect(hiddenArg()).toBeUndefined();
    expect(
      query.mock.calls.some((c) =>
        String(c[0]).includes('select distinct employee_id'),
      ),
    ).toBe(false);
  });

  it('status filter with employeeId=self still carries the hidden pairs', async () => {
    const { service } = world(company(), ALL, E1_TEAM);
    await service.listForOwner(admin('a3'), {
      status: 'pending',
      employeeId: 'a3',
    });
    const arg = mockListLeaveRequests.mock.calls.at(-1)?.[1] as {
      status?: string;
      employeeId?: string;
      hiddenPairs?: unknown;
    };
    expect(arg.status).toBe('pending');
    expect(arg.employeeId).toBe('a3');
    expect(arg.hiddenPairs).toEqual({ employeeIds: ['v1'], createdBy: ['v1'] });
  });

  it('pill counts and the list hide the same pairs under a manager scope', async () => {
    // e1 (manager) has a team scope AND a hidden-pair set; summary must match
    // the list, so the pills equal the listed rows.
    const reqs: Req[] = [A3_REQ, { employee_id: 'v1', created_by: 'a3' }];
    const { service } = world(company(), reqs, E1_TEAM);
    await service.listForOwner(employee('e1'), {});
    const forList = hiddenArg();
    const listArg = mockListLeaveRequests.mock.calls.at(-1)?.[1] as {
      employeeIds?: string[];
    };
    expect(listArg.employeeIds).toEqual(expect.arrayContaining(['e1', 'a3']));
    await service.readSummary(employee('e1'));
    expect(summaryArg()).toEqual(forList);
  });

  it('a disabled owner leaves a hierarchy-less admin request waiting: only its chain sees it', async () => {
    const rows = company({
      owner: { disabled: true },
      a2: { manager_id: null },
    });
    const w = world(rows, [{ employee_id: 'a2', created_by: 'a2' }]);
    await w.service.listForOwner(admin('a1'), {});
    expect(hiddenArg()).toBeDefined();
  });

  it('no tracked admin/viewer requests means no filter (empty company boundary)', async () => {
    const { service } = world(company(), [E2_REQ]);
    await service.listForOwner(admin('a2'), {});
    expect(hiddenArg()).toBeUndefined();
  });

  it('no requests at all is a clean empty read', async () => {
    const { service } = world(company(), []);
    await expect(service.listForOwner(admin('a2'), {})).resolves.toMatchObject({
      data: [],
    });
  });

  it('only tracked subjects are probed: never the owner, never employees', async () => {
    const { service, query } = world(company(), ALL);
    await service.listForOwner(admin('a2'), {});
    const probe = query.mock.calls.find((c) =>
      String(c[0]).includes('select distinct employee_id'),
    )!;
    expect([...((probe[1] as string[][])[1] ?? [])].sort()).toEqual([
      'a1',
      'a2',
      'a3',
      'v1',
    ]);
    expect(String(probe[0])).toContain('tenant_id = $1');
  });

  it('caller id case is not significant', async () => {
    const { service } = world(company(), [A3_REQ], E1_TEAM);
    await service.listForOwner(employee('E1'), {});
    expect(hiddenArg()).toBeUndefined();
  });
});

describe('summary counts use the same hidden pairs as the list', () => {
  it('hands the unrelated admin’s hidden pairs to the count query', async () => {
    const { service } = world(company(), ALL);
    await service.readSummary(admin('a2'));
    expect(summaryArg()).toEqual({
      employeeIds: ['a3', 'v1'],
      createdBy: ['a3', 'v1'],
    });
  });

  it('list and summary derive the identical pairs for one caller', async () => {
    const { service } = world(company(), ALL);
    await service.listForOwner(admin('a2'), {});
    const forList = hiddenArg();
    await service.readSummary(admin('a2'));
    expect(summaryArg()).toEqual(forList);
  });

  it.each([
    ['the owner', admin('owner')],
    ['the nearest manager', employee('e1')],
    ['platform staff', user('staff', Role.COMPANY_ADMIN, true)],
  ])('%s is counted without any hiding', async (_n, caller) => {
    const { service } = world(company(), ALL);
    await service.readSummary(caller);
    expect(summaryArg()).toBeUndefined();
  });
});

describe('a hidden request answers exactly like a missing one', () => {
  const found = () => ({
    request: {
      id: REQ_ID,
      tenant_id: TENANT,
      employee_id: 'a3',
      request_id: 'r',
      start_date: '2026-12-10',
      end_date: '2026-12-11',
      part: 'full_day',
      reason: '',
      created_by: 'a3',
      created_at: '2026-12-01T10:00:00.000Z',
    },
    days: [{ leave_date: '2026-12-10', state: 'approved' }],
  });

  beforeEach(() => {
    mockTenantToday.mockRejectedValue(REACHED);
    mockFindRequestWithDays.mockImplementation(
      (_tx: unknown, _t: string, _id: string, ownerId?: string) =>
        Promise.resolve(
          ownerId === undefined || ownerId === 'a3' ? found() : null,
        ),
    );
  });

  describe('coverage', () => {
    it('is 404 for an unrelated admin, identical to a missing request, no roster read', async () => {
      const { service } = world(company(), [A3_REQ]);
      const hidden = await notFound(service.readCoverage(admin('a2'), REQ_ID));
      mockFindRequestWithDays.mockResolvedValue(null);
      const missing = await notFound(service.readCoverage(admin('a2'), REQ_ID));
      expect(hidden).toEqual(missing);
      expect(mockFindAvailableColleagues).not.toHaveBeenCalled();
    });

    it.each([
      ['the nearest manager', employee('e1')],
      ['the owner', admin('owner')],
      ['platform staff', user('staff', Role.COMPANY_ADMIN, true)],
      ['the requester themself', admin('a3')],
    ])('is readable by %s', async (_n, caller) => {
      mockFindRequestWithDays.mockImplementation(() =>
        Promise.resolve(found()),
      );
      const { service } = world(company(), [A3_REQ], ['e1', 'a3', 'v1', 'e2']);
      await expect(service.readCoverage(caller, REQ_ID)).resolves.toMatchObject(
        {
          anchorDate: '2026-12-10',
        },
      );
    });
  });

  describe('revoke preview', () => {
    it('is 404 for an unrelated admin and for the non-approver admin above', async () => {
      for (const who of ['a2', 'a1']) {
        const { service } = world(company(), [A3_REQ]);
        const body = await notFound(service.previewRevoke(admin(who), REQ_ID));
        expect(body.error_code).toBe('LEAVE_REQUEST_NOT_FOUND');
      }
      expect(mockTenantToday).not.toHaveBeenCalled();
    });

    it('hidden and missing are indistinguishable', async () => {
      const { service } = world(company(), [A3_REQ]);
      const hidden = await notFound(service.previewRevoke(admin('a2'), REQ_ID));
      mockFindRequestWithDays.mockResolvedValue(null);
      const missing = await notFound(
        service.previewRevoke(admin('a2'), REQ_ID),
      );
      expect(hidden).toEqual(missing);
    });

    it.each([
      ['the nearest manager', employee('e1')],
      ['the owner', admin('owner')],
      ['platform staff', user('staff', Role.COMPANY_ADMIN, true)],
    ])('passes the visibility gate for %s', async (_n, caller) => {
      const { service } = world(company(), [A3_REQ]);
      await expect(service.previewRevoke(caller, REQ_ID)).rejects.toBe(REACHED);
    });
  });

  describe('the filer of an on-behalf request', () => {
    const FILED: Req = { employee_id: 'v1', created_by: 'e1' };
    const filedFound = () => ({
      ...found(),
      request: { ...found().request, employee_id: 'v1', created_by: 'e1' },
    });

    it('may read coverage of their own filing, an unrelated admin may not', async () => {
      mockFindRequestWithDays.mockImplementation(() =>
        Promise.resolve(filedFound()),
      );
      const ok = world(company(), [FILED], E1_TEAM);
      await expect(
        ok.service.readCoverage(employee('e1'), REQ_ID),
      ).resolves.toMatchObject({ anchorDate: '2026-12-10' });
      const other = world(company(), [FILED]);
      await notFound(other.service.readCoverage(admin('a2'), REQ_ID));
    });

    it('passes the revoke-preview gate for their own filing', async () => {
      mockFindRequestWithDays.mockImplementation(() =>
        Promise.resolve(filedFound()),
      );
      const { service } = world(company(), [FILED], E1_TEAM);
      await expect(service.previewRevoke(employee('e1'), REQ_ID)).rejects.toBe(
        REACHED,
      );
    });
  });

  describe('cancel preview is the requester’s own and unaffected', () => {
    it('a3 can preview cancelling their own request', async () => {
      const { service } = world(company(), [A3_REQ]);
      await expect(service.previewCancel(admin('a3'), REQ_ID)).rejects.toBe(
        REACHED,
      );
      expect(mockFindRequestWithDays.mock.calls[0][3]).toBe('a3');
    });

    it('nobody else can cancel it: another admin gets 404 from the owner filter', async () => {
      const { service } = world(company(), [A3_REQ]);
      await notFound(service.previewCancel(admin('a2'), REQ_ID));
    });

    it('never runs the hidden-pairs read', async () => {
      const { service, query } = world(company(), [A3_REQ]);
      await service.previewCancel(admin('a3'), REQ_ID).catch(() => undefined);
      expect(
        query.mock.calls.some((c) =>
          String(c[0]).includes('select distinct employee_id'),
        ),
      ).toBe(false);
    });
  });
});
