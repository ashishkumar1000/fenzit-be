import 'reflect-metadata';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from './permissions.guard';
import { OWN_PERMISSIONS, assertTrackedSelf } from './tracked-self';
import { CAN_KEY } from '../decorators/can.decorator';
import { Role } from '../enums/role.enum';
import { ErrorCode } from '../enums/error-code.enum';
import type { RequestUser } from '../interfaces/request-user.interface';
import { permissionsFor, type Permission } from '../permissions/permissions';
import { MeAttendanceController } from '../../attendance/me-attendance.controller';
import { MeLeaveController } from '../../attendance/me-leave.controller';
import { MonthlyController } from '../../attendance/monthly.controller';
import { CorrectionsController } from '../../attendance/corrections.controller';
import { DayStatusesController } from '../../attendance/day-statuses.controller';
import { PayrollPayslipsController } from '../../payroll/payroll-payslips.controller';
import { LeaveService } from '../../attendance/leave.service';
import { PayrollPayslipsService } from '../../payroll/payroll-payslips.service';
import type { PgPoolFactory } from '../pg/pg-pool.factory';
import type { SupabaseClientFactory } from '../factories/supabase-client.factory';

/**
 * Plan 28-20 rules 5, 7 and 8: every `*.own` route is open to a tracked
 * admin/viewer and shut to the owner with ATTENDANCE_NOT_TRACKED. The routes
 * are discovered from the real controllers' @Can metadata, so a new self route
 * is covered without editing this file.
 */
const TENANT = '22222222-2222-4222-8222-222222222222';

const user = (
  role: Role | null,
  over: Partial<RequestUser> = {},
): RequestUser => ({
  userId: '11111111-1111-4111-8111-111111111111',
  tenantId: TENANT,
  role,
  platformAdmin: role === Role.PLATFORM_ADMIN,
  rawJwt: 'jwt',
  ...over,
});
const owner = () => user(Role.COMPANY_ADMIN, { isOwner: true });
const admin = () => user(Role.COMPANY_ADMIN, { isOwner: false });
const viewer = () => user(Role.VIEWER, { isOwner: false });
const employee = () => user(Role.EMPLOYEE, { isOwner: false });

const guard = new PermissionsGuard(new Reflector());
const run = (
  u: RequestUser,
  handler: () => unknown,
  cls: new (...a: never[]) => unknown,
) =>
  guard.canActivate({
    switchToHttp: () => ({ getRequest: () => ({ user: u }) }),
    getHandler: () => handler,
    getClass: () => cls,
  } as unknown as ExecutionContext);

interface Route {
  label: string;
  perm: Permission[];
  handler: () => unknown;
  cls: new (...a: never[]) => unknown;
}

function routesOf(cls: new (...a: never[]) => unknown): Route[] {
  const proto = (cls as unknown as { prototype: Record<string, unknown> })
    .prototype;
  return Object.getOwnPropertyNames(proto)
    .filter((n) => n !== 'constructor' && typeof proto[n] === 'function')
    .map((n) => ({
      label: `${cls.name}.${n}`,
      perm: (Reflect.getMetadata(CAN_KEY, proto[n] as object) ??
        []) as Permission[],
      handler: proto[n] as () => unknown,
      cls,
    }))
    .filter((r) => r.perm.length > 0);
}

const controllers = [
  MeAttendanceController,
  MeLeaveController,
  MonthlyController,
  CorrectionsController,
  DayStatusesController,
  PayrollPayslipsController,
] as unknown as Array<new (...a: never[]) => unknown>;
const all = controllers.flatMap(routesOf);
const ownRoutes = all.filter((r) => r.perm.some((p) => OWN_PERMISSIONS.has(p)));
const otherRoutes = all.filter(
  (r) => !r.perm.some((p) => OWN_PERMISSIONS.has(p)),
);

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as ForbiddenException;
  }
  return null;
};

describe('route discovery sanity', () => {
  it('finds the self routes the story names', () => {
    const labels = ownRoutes.map((r) => r.label);
    for (const wanted of [
      'MeAttendanceController.checkIn',
      'MeLeaveController.apply',
      'MonthlyController',
      'CorrectionsController',
      'DayStatusesController',
      'PayrollPayslipsController.ownHistory',
      'PayrollPayslipsController.ownPayslip',
    ]) {
      expect(labels.some((l) => l.startsWith(wanted))).toBe(true);
    }
    expect(ownRoutes.length).toBeGreaterThanOrEqual(18);
  });
});

describe.each(ownRoutes.map((r) => [r.label, r] as const))(
  'self route %s',
  (_l, r) => {
    it('refuses the owner with 403 ATTENDANCE_NOT_TRACKED', () => {
      const err = refusal(() => run(owner(), r.handler, r.cls));
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err?.getResponse()).toMatchObject({
        error_code: ErrorCode.ATTENDANCE_NOT_TRACKED,
      });
    });

    it.each([
      ['a non-owner admin', admin],
      ['a viewer', viewer],
      ['an employee', employee],
    ])('lets %s through', (_n, make) => {
      expect(run(make(), r.handler, r.cls)).toBe(true);
    });

    it('treats a hand-built user without isOwner as not the owner', () => {
      expect(run(user(Role.COMPANY_ADMIN), r.handler, r.cls)).toBe(true);
    });

    it('gives platform staff nothing (FORBIDDEN, never an own-route pass)', () => {
      const err = refusal(() =>
        run(user(Role.PLATFORM_ADMIN), r.handler, r.cls),
      );
      expect(err?.getResponse()).toMatchObject({
        error_code: ErrorCode.FORBIDDEN,
      });
    });

    it('refuses a person with no membership', () => {
      const err = refusal(() =>
        run(user(null, { tenantId: null }), r.handler, r.cls),
      );
      expect(err?.getResponse()).toMatchObject({
        error_code: ErrorCode.FORBIDDEN,
      });
    });
  },
);

describe('the owner keeps every non-self route the admin role grants', () => {
  it.each(
    otherRoutes
      .filter((r) =>
        r.perm.some((p) => permissionsFor(Role.COMPANY_ADMIN).has(p)),
      )
      .map((r) => [r.label, r] as const),
  )('%s', (_l, r) => {
    expect(run(owner(), r.handler, r.cls)).toBe(true);
  });
});

describe('assertTrackedSelf', () => {
  it('refuses only a strict true', () => {
    expect(() => assertTrackedSelf({ isOwner: true })).toThrow(
      ForbiddenException,
    );
    for (const v of [false, undefined]) {
      expect(() => assertTrackedSelf({ isOwner: v })).not.toThrow();
    }
  });
});

describe('LeaveService.applyForSelf (self-filing)', () => {
  const build = () => {
    const withTransaction = jest
      .fn()
      .mockRejectedValue(new Error('reached the transaction'));
    return {
      service: new LeaveService({
        withTransaction,
      } as unknown as PgPoolFactory),
      withTransaction,
    };
  };
  const dto = {} as never;

  it('refuses the owner before any transaction opens', () => {
    const { service, withTransaction } = build();
    expect(() => service.applyForSelf(owner(), dto, 'req-1')).toThrow(
      ForbiddenException,
    );
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ['admin', admin],
    ['viewer', viewer],
  ])('a non-owner %s reaches the transaction', async (_n, make) => {
    const { service, withTransaction } = build();
    await expect(service.applyForSelf(make(), dto, 'req-1')).rejects.toThrow(
      'reached the transaction',
    );
    expect(withTransaction).toHaveBeenCalledTimes(1);
  });
});

describe('exact grants', () => {
  const own: Permission[] = ['attendance.own', 'leave.own', 'payroll.own'];

  it('OWN_PERMISSIONS is exactly the three self grants', () => {
    expect([...OWN_PERMISSIONS].sort()).toEqual([...own].sort());
  });

  it.each([Role.EMPLOYEE, Role.COMPANY_ADMIN, Role.VIEWER])(
    '%s holds all three',
    (role) => {
      for (const p of own) expect(permissionsFor(role).has(p)).toBe(true);
    },
  );

  it('platform admin and a person with no membership hold none (and no leave.read_team either)', () => {
    for (const role of [Role.PLATFORM_ADMIN, null]) {
      for (const p of [...own, 'leave.read_team' as Permission]) {
        expect(permissionsFor(role).has(p)).toBe(false);
      }
    }
  });

  it('the viewer set is exactly the read-only console plus the self grants', () => {
    expect([...permissionsFor(Role.VIEWER)].sort()).toEqual(
      [
        'job.read_all',
        'customer.read',
        'report.read',
        'report.request',
        'attendance.read',
        'leave.read_team',
        'leave.approve',
        'job.approve',
        'attendance.own',
        'leave.own',
        'payroll.own',
      ].sort(),
    );
  });

  it.each([
    'attendance.manage',
    'payroll.config',
    'leave.create_on_behalf',
    'leave.read_all',
    'leave.types',
    'member.invite',
    'job.write',
  ] as Permission[])('a viewer does not hold %s', (p) => {
    expect(permissionsFor(Role.VIEWER).has(p)).toBe(false);
  });

  it('a viewer reaches leave.own but is refused on a route needing a console grant', () => {
    const handler = () => undefined;
    for (const p of [
      'attendance.manage',
      'payroll.config',
      'leave.create_on_behalf',
    ] as Permission[]) {
      Reflect.defineMetadata(CAN_KEY, [p], handler);
      const err = refusal(() => run(viewer(), handler, class {}));
      expect(err?.getResponse()).toMatchObject({
        error_code: ErrorCode.FORBIDDEN,
      });
    }
    Reflect.defineMetadata(CAN_KEY, ['leave.own'], handler);
    expect(run(viewer(), handler, class {})).toBe(true);
  });

  it('the employee keeps leave.create_on_behalf; the admin keeps console grants', () => {
    expect(permissionsFor(Role.EMPLOYEE).has('leave.create_on_behalf')).toBe(
      true,
    );
    for (const p of [
      'attendance.manage',
      'payroll.config',
      'leave.create_on_behalf',
      'leave.types',
    ] as Permission[]) {
      expect(permissionsFor(Role.COMPANY_ADMIN).has(p)).toBe(true);
    }
  });

  it('a viewer who is a manager keeps the tree-derived approve right', () => {
    expect(permissionsFor(Role.VIEWER).has('leave.approve')).toBe(true);
  });
});

describe('payroll.own tenant isolation', () => {
  const recording = () => {
    const eqs: Array<[string, string, unknown]> = [];
    const mk = (table: string, data: unknown) => {
      const b: Record<string, unknown> = {};
      b.select = jest.fn(() => b);
      b.in = jest.fn(() => b);
      b.order = jest.fn(() => b);
      b.eq = jest.fn((c: string, v: unknown) => {
        eqs.push([table, c, v]);
        return b;
      });
      b.then = (res: (v: unknown) => void) => res({ data, error: null });
      return b;
    };
    const from = jest.fn((t: string) =>
      mk(t, t === 'payroll_month_locks' ? [{ month: '2026-10' }] : []),
    );
    const factory = {
      createAdmin: () => ({ from }),
    } as unknown as SupabaseClientFactory;
    const service = new PayrollPayslipsService(
      factory,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, eqs };
  };

  it("own history is filtered by the caller's tenant AND user, never by anything the client sends", async () => {
    const { service, eqs } = recording();
    await service.ownHistory(admin());
    const slip = eqs.filter(([t]) => t === 'payroll_payslips');
    expect(slip).toContainEqual(['payroll_payslips', 'tenant_id', TENANT]);
    expect(slip).toContainEqual([
      'payroll_payslips',
      'user_id',
      admin().userId,
    ]);
    expect(eqs.filter(([t]) => t === 'payroll_month_locks')).toContainEqual([
      'payroll_month_locks',
      'tenant_id',
      TENANT,
    ]);
  });

  it('a caller with no company is refused, not read across tenants', async () => {
    const { service } = recording();
    await expect(
      service.ownHistory(user(Role.COMPANY_ADMIN, { tenantId: null })),
    ).rejects.toBeDefined();
  });
});
