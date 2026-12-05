import type { PoolClient } from 'pg';
import { HttpException } from '@nestjs/common';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { LeaveService } from './leave.service';
import { LeaveReadService } from './leave-read.service';
import { OnBehalfLeaveDto, OnBehalfPreviewQueryDto } from './dto/leave.dto';

/**
 * Plan 28-20 decide matrix: who may approve / reject / revoke / file on behalf
 * of / see `canDecide` for a request, by subject role (employee, admin,
 * viewer) and caller position. An admin/viewer subject is decided by the
 * nearest active manager and the owner only: never the subject, never a
 * higher manager, never another admin.
 */

const id = (n: number) =>
  `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const TENANT = id(1);
const OWNER = id(2);
const HI = id(3); // admin, reports to the owner
const NEAR = id(4); // admin, reports to HI
const S_ADMIN = id(5); // admin subject, reports to NEAR
const S_VIEWER = id(6); // viewer subject, reports to NEAR
const OTHER = id(7); // unrelated admin
const EMP_MGR = id(8); // plain employee manager of S_EMP
const S_EMP = id(9); // employee subject
const VM = id(10); // viewer who is the nearest manager of S_BY_VIEWER
const S_BY_VIEWER = id(11); // admin subject, reports to VM
const REQ = id(12);
const KEY = id(13);

const row = (
  user_id: string,
  manager_id: string | null,
  role: string,
  extra: Record<string, unknown> = {},
) => ({
  user_id,
  manager_id,
  role,
  is_owner: false,
  status: 'active',
  disabled: false,
  ...extra,
});
const TREE = [
  row(OWNER, null, 'company_admin', { is_owner: true }),
  row(HI, OWNER, 'company_admin'),
  row(NEAR, HI, 'company_admin'),
  row(S_ADMIN, NEAR, 'company_admin'),
  row(S_VIEWER, NEAR, 'viewer'),
  row(OTHER, OWNER, 'company_admin'),
  row(EMP_MGR, HI, 'employee'),
  row(S_EMP, EMP_MGR, 'employee'),
  row(VM, OWNER, 'viewer'),
  row(S_BY_VIEWER, VM, 'company_admin'),
];

const roleOf = (userId: string) =>
  TREE.find((r) => r.user_id === userId)?.role ?? 'employee';
function userOf(userId: string, platformAdmin = false): RequestUser {
  return {
    userId,
    tenantId: TENANT,
    role: roleOf(userId),
    platformAdmin,
  } as unknown as RequestUser;
}

interface Opts {
  subject: string;
  tree?: Array<Record<string, unknown>>;
  sourceDays?: Array<{ leave_date: string; state: string }>;
  lastEvent?: { cause: string; actor_id: string | null };
  /** Who the caller's subtree contains (non-admin on-behalf). */
  subtree?: string[];
}
const DAYS = [{ leave_date: '2026-10-01', state: 'pending' }];

function router(o: Opts) {
  const requestRow = {
    id: REQ,
    tenant_id: TENANT,
    employee_id: o.subject,
    request_id: KEY,
    start_date: '2026-10-01',
    end_date: '2026-10-01',
    part: 'full_day',
    reason: 'x',
    created_by: o.subject,
    created_at: new Date('2026-09-28T10:00:00Z'),
  };
  return (sql: string): { rows: unknown[] } => {
    if (sql.includes('with recursive down'))
      return { rows: (o.subtree ?? []).map((user_id) => ({ user_id })) };
    if (sql.includes('attendance_today'))
      return { rows: [{ today: '2026-09-29' }] };
    if (sql.includes('select now() as now'))
      return { rows: [{ now: new Date('2026-09-29T03:30:00Z') }] };
    if (
      sql.includes('from public.memberships m') &&
      sql.includes('m.manager_id') &&
      sql.includes('join public.users u')
    )
      return { rows: o.tree ?? TREE };
    if (sql.includes('select timezone from public.tenants'))
      return { rows: [{ timezone: 'Asia/Kolkata' }] };
    // Replay probe (request_id = $2): no earlier filing with this key.
    if (sql.includes('request_id = $2') && sql.includes('leave_requests'))
      return { rows: [] };
    if (sql.includes('from public.leave_requests') && sql.includes('id = $2'))
      return { rows: [requestRow] };
    if (
      sql.includes('from public.leave_request_days') &&
      sql.includes('state = any($2::text[])')
    )
      return { rows: o.sourceDays ?? DAYS };
    if (sql.includes('from public.leave_request_days'))
      return { rows: o.sourceDays ?? DAYS };
    if (sql.includes('from public.leave_events'))
      return { rows: o.lastEvent ? [o.lastEvent] : [] };
    if (sql.includes('from public.memberships') && sql.includes('m.status'))
      return { rows: [{ status: 'active' }] };
    if (sql.includes('update public.leave_request_days'))
      return {
        rows: (o.sourceDays ?? DAYS).map((d) => ({ leave_date: d.leave_date })),
      };
    if (sql.includes('select u.name')) return { rows: [{ name: 'Subj' }] };
    return { rows: [] };
  };
}

function fakeTx(r: ReturnType<typeof router>) {
  const queries: { sql: string; params?: unknown[] }[] = [];
  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      return Promise.resolve(r(sql));
    }),
  } as unknown as PoolClient;
  const pg = {
    withTransaction: (w: (c: unknown) => Promise<unknown>) => w(tx),
  } as unknown as PgPoolFactory;
  return { tx, queries, pg };
}

async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof HttpException) {
      const body = e.getResponse() as { error_code?: string };
      return `${e.getStatus()}:${body.error_code}`;
    }
    throw e;
  }
}

const REFUSED = `403:${ErrorCode.NOT_AN_APPROVER}`;
// subject -> [caller, allowed?]
const MATRIX: Array<[string, string, Array<[string, string, boolean]>]> = [
  [
    'employee',
    S_EMP,
    [
      ['self', S_EMP, false],
      ['nearest manager', EMP_MGR, true],
      ['higher manager (admin)', HI, true],
      ['owner', OWNER, true],
      ['other admin', OTHER, true],
    ],
  ],
  [
    'admin',
    S_ADMIN,
    [
      ['self', S_ADMIN, false],
      ['nearest manager', NEAR, true],
      ['higher manager', HI, false],
      ['owner', OWNER, true],
      ['other admin', OTHER, false],
    ],
  ],
  [
    'viewer',
    S_VIEWER,
    [
      ['self', S_VIEWER, false],
      ['nearest manager', NEAR, true],
      ['higher manager', HI, false],
      ['owner', OWNER, true],
      ['other admin', OTHER, false],
    ],
  ],
  [
    'admin under a viewer manager',
    S_BY_VIEWER,
    [
      ['self', S_BY_VIEWER, false],
      ['nearest manager (viewer)', VM, true],
      ['owner', OWNER, true],
      ['other admin', OTHER, false],
    ],
  ],
];
const cases = MATRIX.flatMap(([label, subject, callers]) =>
  callers.map(([who, caller, allowed]) => ({
    label,
    subject,
    who,
    caller,
    allowed,
  })),
);

describe('decide matrix — approve / reject (28-20)', () => {
  it.each(cases)('$label subject, caller $who: allowed=$allowed', async (c) => {
    for (const action of ['approve', 'reject'] as const) {
      const { pg } = fakeTx(router({ subject: c.subject }));
      const svc = new LeaveService(pg);
      const got = await outcome(
        action === 'approve'
          ? svc.approve(userOf(c.caller), REQ, null)
          : svc.reject(userOf(c.caller), REQ, null),
      );
      expect(got).toBe(c.allowed ? 'ok' : REFUSED);
    }
  });

  it('a refused caller changes nothing (no transition, no event)', async () => {
    const { pg, queries } = fakeTx(router({ subject: S_ADMIN }));
    await outcome(new LeaveService(pg).approve(userOf(HI), REQ, null));
    expect(
      queries.some((q) => q.sql.includes('update public.leave_request_days')),
    ).toBe(false);
    expect(queries.some((q) => q.sql.includes('leave_events'))).toBe(false);
  });
});

describe('decide matrix — revoke (28-20)', () => {
  // No future approved days: a caller who passes the gate hits
  // LEAVE_NOT_REVOKABLE; a refused caller is stopped by the gate first.
  it.each(cases)('$label subject, caller $who: allowed=$allowed', async (c) => {
    const { pg } = fakeTx(router({ subject: c.subject, sourceDays: [] }));
    const got = await outcome(
      new LeaveService(pg).revoke(userOf(c.caller), REQ, 'because'),
    );
    expect(got).toBe(
      c.allowed ? `409:${ErrorCode.LEAVE_NOT_REVOKABLE}` : REFUSED,
    );
  });
});

describe('same-decider retry vs a different decider (28-20)', () => {
  const settled = {
    sourceDays: [] as Array<{ leave_date: string; state: string }>,
  };

  it('the same decider retrying a settled approve gets 200', async () => {
    const { pg } = fakeTx(
      router({
        subject: S_ADMIN,
        ...settled,
        lastEvent: { cause: 'approve', actor_id: NEAR },
      }),
    );
    expect(
      await outcome(new LeaveService(pg).approve(userOf(NEAR), REQ, null)),
    ).toBe('ok');
  });

  it('a different decider on a settled request gets 409 LEAVE_NOT_PENDING', async () => {
    const { pg } = fakeTx(
      router({
        subject: S_ADMIN,
        ...settled,
        lastEvent: { cause: 'approve', actor_id: NEAR },
      }),
    );
    expect(
      await outcome(new LeaveService(pg).approve(userOf(OWNER), REQ, null)),
    ).toBe(`409:${ErrorCode.LEAVE_NOT_PENDING}`);
  });

  it('the same decider with a DIFFERENT action (reject after approve) is 409, not 200', async () => {
    const { pg } = fakeTx(
      router({
        subject: S_ADMIN,
        ...settled,
        lastEvent: { cause: 'approve', actor_id: NEAR },
      }),
    );
    expect(
      await outcome(new LeaveService(pg).reject(userOf(NEAR), REQ, null)),
    ).toBe(`409:${ErrorCode.LEAVE_NOT_PENDING}`);
  });

  it('a non-approver is refused (403), not told the request is settled', async () => {
    const { pg } = fakeTx(
      router({
        subject: S_ADMIN,
        ...settled,
        lastEvent: { cause: 'approve', actor_id: NEAR },
      }),
    );
    expect(
      await outcome(new LeaveService(pg).reject(userOf(HI), REQ, null)),
    ).toBe(REFUSED);
  });
});

describe('unresolved routing (28-20)', () => {
  const ownerDisabled = TREE.map((r) =>
    r.user_id === OWNER ? { ...r, disabled: true } : r,
  );
  const noManager = [
    ...ownerDisabled.filter((r) => r.user_id !== S_ADMIN),
    row(S_ADMIN, null, 'company_admin'),
  ];

  it('owner disabled and no manager: every caller gets 409 APPROVER_UNRESOLVED', async () => {
    for (const caller of [OTHER, HI, S_ADMIN]) {
      const { pg } = fakeTx(router({ subject: S_ADMIN, tree: noManager }));
      expect(
        await outcome(new LeaveService(pg).approve(userOf(caller), REQ, null)),
      ).toBe(`409:${ErrorCode.APPROVER_UNRESOLVED}`);
    }
  });

  it('platform staff keep the support override even when unresolved', async () => {
    const { pg } = fakeTx(router({ subject: S_ADMIN, tree: noManager }));
    const staff = {
      ...userOf(id(14), true),
      role: Role.PLATFORM_ADMIN,
    } as RequestUser;
    expect(await outcome(new LeaveService(pg).approve(staff, REQ, null))).toBe(
      'ok',
    );
  });

  it('an A<->B loop above the subject: 409 for everyone but the owner/platform', async () => {
    const loop = [
      row(OWNER, null, 'company_admin', { is_owner: true }),
      row(S_ADMIN, NEAR, 'company_admin'),
      row(NEAR, S_ADMIN, 'company_admin', { status: 'deactivated' }),
    ];
    const { pg } = fakeTx(router({ subject: S_ADMIN, tree: loop }));
    expect(
      await outcome(new LeaveService(pg).approve(userOf(OTHER), REQ, null)),
    ).toBe(`409:${ErrorCode.APPROVER_UNRESOLVED}`);
    const again = fakeTx(router({ subject: S_ADMIN, tree: loop }));
    expect(
      await outcome(
        new LeaveService(again.pg).approve(userOf(OWNER), REQ, null),
      ),
    ).toBe('ok');
  });
});

describe('list canDecide (28-20)', () => {
  const pending = { id: REQ, derived_status: 'pending' };
  async function decisions(subject: string, caller: string) {
    const { tx, pg } = fakeTx(router({ subject }));
    const svc = new LeaveReadService(pg, {} as never) as unknown as {
      readPageDecisions: (...a: unknown[]) => Promise<Map<string, unknown>>;
    };
    const map = await svc.readPageDecisions(
      tx,
      TENANT,
      [{ ...pending, employee_id: subject, created_by: subject }],
      {
        callerId: caller,
        callerIsAdmin: roleOf(caller) === 'company_admin',
        callerIsPlatform: false,
      },
    );
    return map.get(REQ);
  }

  it.each(cases)('$label subject, caller $who: allowed=$allowed', async (c) => {
    const d = (await decisions(c.subject, c.caller)) as {
      canDecide: boolean;
      reason: string | null;
    };
    expect(d.canDecide).toBe(c.allowed);
    if (!c.allowed) expect(d.reason).toBe('higher_manager');
  });

  it('list canDecide always agrees with the approve gate', async () => {
    for (const c of cases) {
      const d = (await decisions(c.subject, c.caller)) as {
        canDecide: boolean;
      };
      const { pg } = fakeTx(router({ subject: c.subject }));
      const got = await outcome(
        new LeaveService(pg).approve(userOf(c.caller), REQ, null),
      );
      expect(d.canDecide).toBe(got === 'ok');
    }
  });
});

describe('on-behalf preview and filing (28-20)', () => {
  const dto = Object.assign(new OnBehalfPreviewQueryDto(), {
    startDate: '2026-11-23',
    endDate: '2026-11-24',
    part: 'full_day',
  });
  async function preview(subject: string, caller: string) {
    const { pg } = fakeTx(router({ subject, subtree: [subject] }));
    const svc = new LeaveReadService(pg, {} as never);
    jest
      .spyOn(
        svc as unknown as {
          previewApplyTransact: () => Promise<unknown>;
        },
        'previewApplyTransact',
      )
      .mockImplementation(() => Promise.resolve({ ok: true }));
    return (await svc.previewApplyOnBehalf(
      userOf(caller),
      Object.assign(dto, { employeeId: subject }),
    )) as {
      ok: boolean;
    };
  }

  // Employee subject rules are unchanged and checked elsewhere; here the
  // tracked rows: only the nearest manager and the owner may preview.
  it.each(cases.filter((c) => c.subject !== S_EMP))(
    'preview $label subject, caller $who: allowed=$allowed',
    async (c) => {
      expect((await preview(c.subject, c.caller)).ok).toBe(c.allowed);
    },
  );

  it.each(cases.filter((c) => c.subject !== S_EMP))(
    'file on behalf $label subject, caller $who: ' + 'allowed=$allowed',
    async (c) => {
      const { pg, queries } = fakeTx(
        router({ subject: c.subject, subtree: [c.subject] }),
      );
      const body = Object.assign(new OnBehalfLeaveDto(), {
        employeeId: c.subject,
        startDate: '2026-10-01',
        endDate: '2026-10-01',
        part: 'full_day',
        reason: 'x',
      });
      const got = await outcome(
        new LeaveService(pg).applyOnBehalf(userOf(c.caller), body, KEY),
      );
      if (!c.allowed) {
        expect(got).toBe(`404:${ErrorCode.ATTENDANCE_EMPLOYEE_NOT_FOUND}`);
        expect(
          queries.some((q) =>
            q.sql.includes('insert into public.leave_requests'),
          ),
        ).toBe(false);
      } else {
        expect(got).not.toBe(`404:${ErrorCode.ATTENDANCE_EMPLOYEE_NOT_FOUND}`);
      }
    },
  );

  it('the owner as subject is never a valid on-behalf target', async () => {
    const { pg } = fakeTx(router({ subject: OWNER, subtree: [OWNER] }));
    const body = Object.assign(new OnBehalfLeaveDto(), {
      employeeId: OWNER,
      startDate: '2026-10-01',
      endDate: '2026-10-01',
      part: 'full_day',
      reason: 'x',
    });
    // The membership probe filters `not m.is_owner`; the router answers a row
    // for it, so assert the tree gate does not let a non-owner through either.
    expect(
      await outcome(
        new LeaveService(pg).applyOnBehalf(userOf(OTHER), body, KEY),
      ),
    ).not.toBe('ok');
  });
});
