import * as fs from 'fs';
import * as path from 'path';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { approveRefusal, lockRefusal, type LockGateInput } from './lock-gate';
import { SalaryStructuresService } from './salary-structures.service';
import type { PutSalaryStructureDto } from './dto/salary-structures.dto';
import { authoritySetFor } from '../members/authority-set';
import { loadApprovalTree } from '../attendance/approval-routing';
import {
  TENANT,
  company,
  fakeTx,
  statusAndCode,
} from '../members/tree-fixture-spec';

/**
 * Plan 28-20, Epic 28 regressions: making admins and viewers tracked and paid
 * must not hand them the owner's controls, and must never make the owner paid.
 */
const gateInput: LockGateInput = {
  month: '2026-11',
  today: '2026-12-03',
  firstSalaryMonth: '2026-09',
  salaryMonth: '2026-11',
  callerId: 'owner',
  owner: { userId: 'owner', name: 'Asha', disabled: false },
  locked: false,
  runInFlight: false,
  hasCompletedRun: true,
  lastRunDivisor: 'fixed-26',
  divisor: 'fixed-26',
  stagedExtras: 0,
  latestRunApproved: true,
};

describe('a tracked admin or viewer is still not the owner', () => {
  it.each(['a1', 'a3', 'v1', 'e1'])(
    '%s gets 403 PAYROLL_OWNER_ONLY on lock and on approve',
    (caller) => {
      for (const refusal of [
        lockRefusal({ ...gateInput, callerId: caller }),
        approveRefusal({ ...gateInput, callerId: caller }),
      ]) {
        expect(refusal).toMatchObject({
          httpStatus: 403,
          code: ErrorCode.PAYROLL_OWNER_ONLY,
        });
      }
    },
  );

  it('...whatever the month state', () => {
    for (const patch of [
      { locked: true },
      { runInFlight: true },
      { latestRunApproved: false },
      { stagedExtras: 3 },
    ]) {
      expect(
        lockRefusal({ ...gateInput, callerId: 'a1', ...patch })?.httpStatus,
      ).toBe(403);
    }
  });

  it('the owner still passes the same gate', () => {
    expect(lockRefusal(gateInput)).toBeNull();
    expect(approveRefusal(gateInput)).toBeNull();
  });
});

describe("the owner is in every tracked admin/viewer's approval set", () => {
  it("whatever the depth, so an admin's pay is always changeable by the owner", async () => {
    const tree = await loadApprovalTree(fakeTx(company()).tx, TENANT);
    for (const id of ['a1', 'a2', 'a3', 'v1']) {
      expect(authoritySetFor(tree, id)).toContain('owner');
    }
  });

  it('the run population filters on the owner flag, not the role (admins and viewers are paid)', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, 'payroll-run-engine.service.ts'),
      'utf8',
    );
    expect(src).toMatch(/\.eq\(['"]is_owner['"], false\)/);
    expect(src).not.toMatch(/\.eq\(['"]role['"],\s*['"]employee['"]\)/);
  });
});

describe('no salary structure can be saved for the owner', () => {
  const dto = {
    effectiveFrom: '2026-12-01',
    lines: [],
  } as unknown as PutSalaryStructureDto;
  const user = (over: Partial<RequestUser>): RequestUser => ({
    userId: 'a1',
    tenantId: TENANT,
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'j',
    ...over,
  });

  function build() {
    const tables: string[] = [];
    const rpc = jest.fn();
    const tree = company().map(({ disabled, ...r }) => ({
      ...r,
      users: { disabled },
    }));
    const from = jest.fn((table: string) => {
      tables.push(table);
      let wide = false;
      const b: Record<string, unknown> = {};
      b.select = jest.fn((s: string) => {
        wide = s.includes('is_owner');
        return b;
      });
      b.eq = jest.fn(() => b);
      b.order = jest.fn(() => b);
      b.range = jest.fn((from: number, to: number) =>
        Promise.resolve({
          data: wide ? tree.slice(from, to + 1) : [],
          error: null,
        }),
      );
      b.maybeSingle = jest.fn(() =>
        Promise.resolve({
          data: { id: 'm-owner', user_id: 'owner' },
          error: null,
        }),
      );
      b.then = (res: (v: unknown) => void) =>
        res({ data: wide ? tree : [], error: null });
      return b;
    });
    const factory = {
      createAdmin: () => ({ from, rpc }),
    } as unknown as SupabaseClientFactory;
    return { service: new SalaryStructuresService(factory), tables, rpc };
  }

  it.each([
    ['the owner themself', user({ userId: 'owner', isOwner: true })],
    ['an admin', user({ userId: 'a1' })],
    [
      'platform staff',
      user({ userId: 'staff', platformAdmin: true, role: Role.PLATFORM_ADMIN }),
    ],
  ])(
    '%s is refused ATTENDANCE_NOT_TRACKED and nothing is written',
    async (_n, u) => {
      const { service, tables, rpc } = build();
      expect(await statusAndCode(service.save(u, 'owner', dto))).toEqual([
        403,
        'ATTENDANCE_NOT_TRACKED',
      ]);
      expect(tables).not.toContain('salary_structures');
      expect(tables).not.toContain('salary_components');
      expect(rpc).not.toHaveBeenCalled();
    },
  );
});
