/**
 * 28-20 leave inbox visibility, real DB. An admin's or viewer's request is
 * seen only by its resolved approver, the owner, platform staff and the
 * requester; employee requests stay visible to every admin. The pills' counts
 * must equal the rows the same caller can list, and a hidden request answers
 * like a missing one on coverage and the revoke preview.
 *
 * Tree: OWNER > ADMIN1, ADMIN2 ; ADMIN1 > MGR (employee) ; MGR > ADMIN3, VIEWER1 ;
 * ADMIN3 > EMP1. Throwaway tenant, removed again in teardown.
 */
import { ConfigService } from '@nestjs/config';
import { HttpException } from '@nestjs/common';
import { PgPoolFactory } from '../../src/common/pg/pg-pool.factory';
import { LeaveReadService } from '../../src/attendance/leave-read.service';
import {
  TrackedFixture,
  IS_REAL_DB,
  DATABASE_URL,
  type SeedMember,
} from '../helpers/tracked-fixture';

jest.setTimeout(120_000);
const maybeDescribe = IS_REAL_DB ? describe : describe.skip;

const m = (
  role: SeedMember['role'],
  manager: string | null,
  extra: Partial<SeedMember> = {},
): SeedMember => ({ role, manager, ...extra });

maybeDescribe('28-20 leave inbox visibility (real DB)', () => {
  const fx = new TrackedFixture();
  let svc: LeaveReadService;
  let probeDate = '';
  const req: Record<string, string> = {};

  const who = (key: string, role = 'company_admin', platformAdmin = false) =>
    ({
      userId: fx.ids[key],
      tenantId: fx.tenant,
      role,
      platformAdmin,
      rawJwt: '',
    }) as never;

  async function file(
    name: string,
    subject: string,
    state: 'pending' | 'approved',
    filer = subject,
    dayOffset = 0,
  ) {
    const id = (
      await fx.pool.query<{ id: string }>(
        `insert into public.leave_requests
           (tenant_id, employee_id, request_id, start_date, end_date, part, reason, created_by)
         values ($1, $2, gen_random_uuid(), $3::date + $5::int, $3::date + $5::int, 'full_day', 'probe', $4) returning id`,
        [fx.tenant, fx.ids[subject], probeDate, fx.ids[filer], dayOffset],
      )
    ).rows[0].id;
    await fx.pool.query(
      `insert into public.leave_request_days (tenant_id, leave_request_id, employee_id, leave_date, state)
       values ($1, $2, $3, $4::date + $6::int, $5)`,
      [fx.tenant, id, fx.ids[subject], probeDate, state, dayOffset],
    );
    req[name] = id;
  }

  beforeAll(async () => {
    probeDate = (
      await fx.pool.query<{ d: string }>(
        "select (now() at time zone 'Asia/Kolkata')::date::text as d",
      )
    ).rows[0].d;
    await fx.seed({
      OWNER: m('company_admin', null, { owner: true }),
      ADMIN1: m('company_admin', 'OWNER'),
      ADMIN2: m('company_admin', 'OWNER'),
      MGR: m('employee', 'ADMIN1'),
      ADMIN3: m('company_admin', 'MGR'),
      VIEWER1: m('viewer', 'MGR'),
      EMP1: m('employee', 'ADMIN3'),
    });
    await file('A3_PENDING', 'ADMIN3', 'pending');
    await file('A3_APPROVED', 'ADMIN3', 'approved', 'ADMIN3', 1);
    await file('V1_PENDING', 'VIEWER1', 'pending');
    await file('E1_PENDING', 'EMP1', 'pending');
    // ADMIN2 (peer of ADMIN1 under the owner) asks too: only the owner sees it.
    await file('A2_PENDING', 'ADMIN2', 'pending');
    svc = new LeaveReadService(
      new PgPoolFactory({
        getOrThrow: () => DATABASE_URL,
      } as unknown as ConfigService),
      {
        presignReadUrl: () => Promise.resolve('https://signed.example/x'),
      } as never,
    );
  });

  afterAll(async () => {
    if (!IS_REAL_DB) return;
    await fx.teardown();
  });

  const listed = async (caller: never) =>
    (await svc.listForOwner(caller, { limit: 50 })).data
      .map((r) => r.id)
      .sort();
  const ids = (...names: string[]) => names.map((n) => req[n]).sort();
  const code = async (p: Promise<unknown>) => {
    const e = (await p.catch((x: unknown) => x)) as HttpException;
    return [
      e.getStatus?.(),
      (e.getResponse?.() as { error_code?: string })?.error_code,
    ];
  };

  it.each([
    [
      'the owner sees every request',
      () => who('OWNER'),
      ['A3_PENDING', 'A3_APPROVED', 'V1_PENDING', 'E1_PENDING', 'A2_PENDING'],
    ],
    [
      'platform staff sees every request',
      () => who('ADMIN1', 'company_admin', true),
      ['A3_PENDING', 'A3_APPROVED', 'V1_PENDING', 'E1_PENDING', 'A2_PENDING'],
    ],
    [
      'an unrelated admin sees only employee requests',
      () => who('ADMIN2'),
      ['E1_PENDING', 'A2_PENDING'],
    ],
    [
      'the admin above the nearest manager sees only employee requests',
      () => who('ADMIN1'),
      ['E1_PENDING'],
    ],
    [
      'the requester sees their own plus employees, not a peer viewer',
      () => who('ADMIN3'),
      ['A3_PENDING', 'A3_APPROVED', 'E1_PENDING'],
    ],
  ])('list: %s', async (_n, caller, want) => {
    expect(await listed(caller())).toEqual(ids(...(want as string[])));
  });

  it('the nearest active manager sees the admin and viewer reporting to them', async () => {
    const got = await listed(who('MGR', 'employee'));
    expect(got).toEqual(
      ids('A3_PENDING', 'A3_APPROVED', 'V1_PENDING', 'E1_PENDING'),
    );
  });

  it.each(['OWNER', 'ADMIN1', 'ADMIN2', 'ADMIN3'])(
    'pill counts equal the listed rows for %s',
    async (key) => {
      const caller = who(key);
      const rows = (await svc.listForOwner(caller, { limit: 50 })).data;
      const counts = (await svc.readSummary(caller)).counts;
      const byStatus: Record<string, number> = {};
      for (const r of rows) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
      for (const status of [
        'pending',
        'approved',
        'rejected',
        'revoked',
        'cancelled',
      ] as const) {
        expect(counts[status]).toBe(byStatus[status] ?? 0);
      }
    },
  );

  it('the status filter and the visibility filter compose', async () => {
    const r = await svc.listForOwner(who('ADMIN2'), {
      status: 'approved',
      limit: 50,
    });
    expect(r.data).toEqual([]); // the only approved row is a hidden admin's
  });

  it('keyset paging never leaks a hidden row between pages', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await svc.listForOwner(who('ADMIN2'), { limit: 1, cursor });
      seen.push(...page.data.map((r) => r.id));
      if (!page.hasMore) break;
      cursor = page.nextCursor ?? undefined;
    }
    expect(seen.sort()).toEqual(ids('E1_PENDING', 'A2_PENDING'));
  });

  it('coverage: hidden answers 404 exactly like a random id; visible answers', async () => {
    const hidden = await code(
      svc.readCoverage(who('ADMIN2'), req['A3_PENDING']),
    );
    const missing = await code(
      svc.readCoverage(who('ADMIN2'), '99999999-9999-4999-8999-999999999999'),
    );
    expect(hidden).toEqual([404, 'LEAVE_REQUEST_NOT_FOUND']);
    expect(hidden).toEqual(missing);
    await expect(
      svc.readCoverage(who('OWNER'), req['A3_PENDING']),
    ).resolves.toMatchObject({ anchorDate: probeDate });
    await expect(
      svc.readCoverage(who('ADMIN2'), req['E1_PENDING']),
    ).resolves.toMatchObject({ anchorDate: probeDate });
  });

  it('revoke preview: hidden answers 404 like a missing one; the approver proceeds', async () => {
    expect(
      await code(svc.previewRevoke(who('ADMIN2'), req['A3_APPROVED'])),
    ).toEqual([404, 'LEAVE_REQUEST_NOT_FOUND']);
    expect(
      await code(
        svc.previewRevoke(
          who('ADMIN2'),
          '99999999-9999-4999-8999-999999999999',
        ),
      ),
    ).toEqual([404, 'LEAVE_REQUEST_NOT_FOUND']);
    const ok = await svc.previewRevoke(who('OWNER'), req['A3_APPROVED']);
    expect(ok.action).toBe('revoke');
    const viaMgr = await svc.previewRevoke(
      who('MGR', 'employee'),
      req['A3_APPROVED'],
    );
    expect(viaMgr.request.id).toBe(req['A3_APPROVED']);
  });

  it('cancel preview of your own request works whoever else is hidden', async () => {
    const own = await svc.previewCancel(who('ADMIN3'), req['A3_PENDING']);
    expect(own.action).toBe('cancel');
    expect(
      await code(svc.previewCancel(who('ADMIN2'), req['A3_PENDING'])),
    ).toEqual([404, 'LEAVE_REQUEST_NOT_FOUND']);
  });

  it('an inactive nearest manager hands visibility to the next active one', async () => {
    await fx.pool.query(
      "update public.memberships set status = 'deactivated' where tenant_id = $1 and user_id = $2",
      [fx.tenant, fx.ids['MGR']],
    );
    try {
      expect(await listed(who('ADMIN1'))).toEqual(
        ids('A3_PENDING', 'A3_APPROVED', 'V1_PENDING', 'E1_PENDING'),
      );
      expect(await listed(who('ADMIN2'))).toEqual(
        ids('E1_PENDING', 'A2_PENDING'),
      );
    } finally {
      await fx.pool.query(
        "update public.memberships set status = 'active' where tenant_id = $1 and user_id = $2",
        [fx.tenant, fx.ids['MGR']],
      );
    }
  });

  it('the filer of an on-behalf request sees their own filing (list, summary, coverage, revoke preview)', async () => {
    // ADMIN2 (unrelated to VIEWER1's chain) filed this for VIEWER1.
    await file('V1_BY_A2', 'VIEWER1', 'approved', 'ADMIN2', 3);
    try {
      expect(await listed(who('ADMIN2'))).toEqual(
        ids('E1_PENDING', 'A2_PENDING', 'V1_BY_A2'),
      );
      // Still hidden from another unrelated admin.
      expect(await listed(who('ADMIN1'))).toEqual(ids('E1_PENDING'));
      const { counts } = await svc.readSummary(who('ADMIN2'));
      expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(3);
      await expect(
        svc.readCoverage(who('ADMIN2'), req['V1_BY_A2']),
      ).resolves.toBeDefined();
      expect(
        (await svc.previewRevoke(who('ADMIN2'), req['V1_BY_A2'])).request.id,
      ).toBe(req['V1_BY_A2']);
      expect(
        await code(svc.readCoverage(who('ADMIN1'), req['V1_BY_A2'])),
      ).toEqual([404, 'LEAVE_REQUEST_NOT_FOUND']);
    } finally {
      await fx.pool.query(
        'delete from public.leave_request_days where leave_request_id = $1',
        [req['V1_BY_A2']],
      );
      await fx.pool.query('delete from public.leave_requests where id = $1', [
        req['V1_BY_A2'],
      ]);
    }
  });
});
