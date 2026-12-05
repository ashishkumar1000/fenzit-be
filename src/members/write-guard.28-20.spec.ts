import * as fs from 'fs';
import * as path from 'path';
import { assertMayEditPay, canEditPayFlags } from './write-guard';
import { authoritySetFor } from './authority-set';
import { loadApprovalTree } from '../attendance/approval-routing';
import {
  TENANT,
  company,
  fakeSupabase,
  fakeTx,
  statusAndCode,
  type Row,
} from './tree-fixture-spec';

/**
 * Plan 28-20 §4 write guard, as a tester: the requirement is "only the first
 * active admin above a tracked admin/viewer, or the owner, may change their
 * pay/attendance; never the subject; nobody touches the owner".
 */
const FORBIDDEN: [number, string] = [403, 'FORBIDDEN'];
const NO_ONE: [number, string] = [409, 'MEMBERSHIP_STATE'];
const NOT_TRACKED: [number, string] = [403, 'ATTENDANCE_NOT_TRACKED'];

type Source = 'pg' | 'postgrest';
const sources: Source[] = ['pg', 'postgrest'];

function guard(
  source: Source,
  rows: Row[],
  caller: string,
  subject: string,
  platformAdmin = false,
) {
  const c = { userId: caller, platformAdmin };
  if (source === 'pg') {
    return assertMayEditPay(fakeTx(rows).tx, TENANT, c, subject);
  }
  return assertMayEditPay(fakeSupabase(rows).client, TENANT, c, subject);
}

describe.each(sources)('assertMayEditPay via %s', (source) => {
  // a3 (admin) and v1 (viewer) sit under a plain employee e1 under admin a1.
  describe.each(['a3', 'v1'])(
    'tracked subject %s under a plain employee',
    (s) => {
      it.each([
        ['the subject themself', s, FORBIDDEN],
        ['their plain-employee manager', 'e1', FORBIDDEN],
        ['the first admin above', 'a1', 'ok'],
        ['the owner', 'owner', 'ok'],
        ['an unrelated admin', 'a2', FORBIDDEN],
        ['their own report', 'e2', FORBIDDEN],
      ] as const)('%s', async (_n, caller, want) => {
        expect(
          await statusAndCode(guard(source, company(), caller, s)),
        ).toEqual(want);
      });

      it('a platform admin passes', async () => {
        expect(
          await statusAndCode(guard(source, company(), 'staff', s, true)),
        ).toBe('ok');
      });

      it('caller id case is not significant', async () => {
        expect(await statusAndCode(guard(source, company(), 'A1', s))).toBe(
          'ok',
        );
      });
    },
  );

  it('an admin directly under the owner answers to the owner only', async () => {
    const rows = company();
    expect(await statusAndCode(guard(source, rows, 'a2', 'a1'))).toEqual(
      FORBIDDEN,
    );
    expect(await statusAndCode(guard(source, rows, 'a1', 'a1'))).toEqual(
      FORBIDDEN,
    );
    expect(await statusAndCode(guard(source, rows, 'owner', 'a1'))).toBe('ok');
  });

  it('an employee subject is unchanged: anyone who reaches the guard passes', async () => {
    for (const caller of ['a2', 'e2', 'a1']) {
      expect(await statusAndCode(guard(source, company(), caller, 'e2'))).toBe(
        'ok',
      );
    }
  });

  it("an unknown subject id is not this guard's business", async () => {
    expect(await statusAndCode(guard(source, company(), 'a2', 'ghost'))).toBe(
      'ok',
    );
  });

  describe('chain edges', () => {
    it.each([
      ['disabled', { disabled: true }],
      ['invited', { status: 'invited' as const }],
      ['removed', { status: 'removed' as const }],
    ])('an %s admin above is skipped up to the owner', async (_n, over) => {
      const rows = company({ a1: over });
      expect(await statusAndCode(guard(source, rows, 'a1', 'a3'))).toEqual(
        FORBIDDEN,
      );
      expect(await statusAndCode(guard(source, rows, 'owner', 'a3'))).toBe(
        'ok',
      );
    });

    it('a disabled owner leaves the admin above as the only authority', async () => {
      const rows = company({ owner: { disabled: true } });
      expect(await statusAndCode(guard(source, rows, 'owner', 'a3'))).toEqual(
        FORBIDDEN,
      );
      expect(await statusAndCode(guard(source, rows, 'a1', 'a3'))).toBe('ok');
    });

    it('nobody active in the set: 409 for every caller except platform staff', async () => {
      const rows = company({ owner: { disabled: true } });
      for (const caller of ['a1', 'owner', 'a2', 'a3']) {
        expect(await statusAndCode(guard(source, rows, caller, 'a2'))).toEqual(
          NO_ONE,
        );
      }
      expect(
        await statusAndCode(guard(source, rows, 'staff', 'a2', true)),
      ).toBe('ok');
    });

    it('a removed subject answers to the owner only', async () => {
      const rows = company({ a3: { status: 'removed', manager_id: null } });
      expect(await statusAndCode(guard(source, rows, 'a1', 'a3'))).toEqual(
        FORBIDDEN,
      );
      expect(await statusAndCode(guard(source, rows, 'a3', 'a3'))).toEqual(
        FORBIDDEN,
      );
      expect(await statusAndCode(guard(source, rows, 'owner', 'a3'))).toBe(
        'ok',
      );
    });

    it('a removed subject whose pointer was NOT nulled still ignores the old chain', async () => {
      const rows = company({ a3: { status: 'removed' } });
      expect(await statusAndCode(guard(source, rows, 'a1', 'a3'))).toEqual(
        FORBIDDEN,
      );
    });

    it('a corrupt employee loop terminates; the owner still passes, the subject never does', async () => {
      const rows = company({
        e1: { manager_id: 'v1' },
        v1: { manager_id: 'e1' },
      });
      expect(await statusAndCode(guard(source, rows, 'owner', 'a3'))).toBe(
        'ok',
      );
      expect(await statusAndCode(guard(source, rows, 'a3', 'v1'))).toEqual(
        FORBIDDEN,
      );
      expect(await statusAndCode(guard(source, rows, 'a1', 'v1'))).toEqual(
        FORBIDDEN,
      );
    });
  });

  describe('the owner as subject', () => {
    it.each(['owner', 'a1', 'e1'])(
      'caller %s is refused ATTENDANCE_NOT_TRACKED',
      async (c) => {
        expect(
          await statusAndCode(guard(source, company(), c, 'owner')),
        ).toEqual(NOT_TRACKED);
      },
    );

    it('even platform staff cannot write to the owner', async () => {
      expect(
        await statusAndCode(guard(source, company(), 'staff', 'owner', true)),
      ).toEqual(NOT_TRACKED);
    });

    it('subject id case is not significant', async () => {
      expect(
        await statusAndCode(guard(source, company(), 'a1', 'OWNER')),
      ).toEqual(NOT_TRACKED);
    });
  });
});

describe('guard sources', () => {
  it('PostgREST embed carries the FK hint (PGRST201 regression)', async () => {
    const { client, selects } = fakeSupabase(company());
    await assertMayEditPay(client, TENANT, { userId: 'owner' }, 'a3');
    expect(selects).toHaveLength(1);
    expect(selects[0]).toContain('users!memberships_user_id_fkey(disabled)');
    expect(selects[0]).not.toMatch(/[ ,]users\(/);
  });

  it('PostgREST read is tenant-filtered', async () => {
    const { client, eqs } = fakeSupabase(company());
    await assertMayEditPay(client, TENANT, { userId: 'owner' }, 'a3');
    expect(eqs).toContainEqual(['tenant_id', TENANT]);
  });

  it('pg read is tenant-scoped', async () => {
    const { tx, query } = fakeTx(company());
    await assertMayEditPay(tx, TENANT, { userId: 'owner' }, 'a3');
    expect(query.mock.calls[0][1]).toEqual([TENANT]);
  });

  it('a failed read refuses (500) and never lets the write through', async () => {
    const { client } = fakeSupabase(company(), { message: 'boom' });
    const [status] = (await statusAndCode(
      assertMayEditPay(client, TENANT, { userId: 'owner' }, 'a3'),
    )) as [number, string];
    expect(status).toBe(500);
  });

  it('the pg and PostgREST trees give the same authority set', async () => {
    const rows = company();
    const pgTree = await loadApprovalTree(fakeTx(rows).tx, TENANT);
    expect(authoritySetFor(pgTree, 'a3')).toEqual(['a1', 'owner']);
    expect(authoritySetFor(pgTree, 'e2')).toBeNull();
    expect(authoritySetFor(pgTree, 'owner')).toBeNull();
  });
});

describe('canEditPayFlags', () => {
  const ids = ['owner', 'a1', 'a2', 'a3', 'v1', 'e2', 'ghost'];
  const flagsFor = async (
    caller: string,
    platformAdmin = false,
    rows = company(),
  ) =>
    Object.fromEntries(
      await canEditPayFlags(
        fakeTx(rows).tx,
        TENANT,
        { userId: caller, platformAdmin },
        ids,
      ),
    );

  it('is false for the owner whoever asks, platform staff included', async () => {
    for (const [caller, staff] of [
      ['owner', false],
      ['a1', false],
      ['staff', true],
    ] as const) {
      expect((await flagsFor(caller, staff)).owner).toBe(false);
    }
  });

  it('first admin above: true for their chain and employees, false for self, owner and peers', async () => {
    expect(await flagsFor('a1')).toEqual({
      owner: false,
      a1: false,
      a2: false,
      a3: true,
      v1: true,
      e2: true,
      ghost: false,
    });
  });

  it('the owner may edit every non-owner', async () => {
    expect(await flagsFor('owner')).toEqual({
      owner: false,
      a1: true,
      a2: true,
      a3: true,
      v1: true,
      e2: true,
      ghost: false,
    });
  });

  it('an unrelated admin only gets employees', async () => {
    expect(await flagsFor('a2')).toEqual({
      owner: false,
      a1: false,
      a2: false,
      a3: false,
      v1: false,
      e2: true,
      ghost: false,
    });
  });

  it('a plain employee manager gets no admin/viewer', async () => {
    const f = await flagsFor('e1');
    expect([f.a3, f.v1, f.a1]).toEqual([false, false, false]);
  });

  it('an empty authority set answers false', async () => {
    const f = await flagsFor(
      'a1',
      false,
      company({ owner: { disabled: true } }),
    );
    expect(f.a2).toBe(false);
  });

  it('platform staff may edit every non-owner member', async () => {
    const f = await flagsFor('staff', true);
    expect([f.a1, f.a3, f.e2, f.ghost]).toEqual([true, true, true, false]);
  });

  it('agrees with the guard for every member and caller', async () => {
    for (const caller of ['owner', 'a1', 'a2', 'a3', 'e1', 'e2']) {
      const flags = await flagsFor(caller);
      for (const id of ids.filter((i) => i !== 'ghost')) {
        const verdict = await statusAndCode(guard('pg', company(), caller, id));
        expect(flags[id]).toBe(verdict === 'ok');
      }
    }
  });
});

describe('every plan §4 write is wired to the guard', () => {
  const src = path.resolve(__dirname, '..');
  const read = (f: string) => fs.readFileSync(path.join(src, f), 'utf8');
  it.each([
    ['payroll/salary-structures.service.ts', 'assertMayEditPay'],
    ['payroll/payroll-run-override.service.ts', 'assertMayEditPay'],
    ['payroll/pf-exclusion.service.ts', 'assertMayEditPay'],
    ['payroll/payroll-offcycle.service.ts', 'assertMayEditPay'],
    ['payroll/offcycle-update.service.ts', 'assertMayEditPay'],
    ['payroll/offcycle-cancel.service.ts', 'assertMayEditPay'],
    ['payroll/offcycle-repeat.service.ts', 'assertMayEditPay'],
    ['payroll/offcycle-repeat-cancel.service.ts', 'assertMayEditPay'],
    ['attendance/corrections.service.ts', 'assertSubjectWritable'],
    ['attendance/leave-balance.service.ts', 'assertSubjectWritable'],
    ['attendance/weekly-offs.service.ts', 'assertSubjectWritable'],
    ['attendance/enrolments.service.ts', 'assertSubjectWritable'],
    ['attendance/leave-types.service.ts', 'assertSubjectWritable'],
    ['members/members.service.ts', 'assertMayEditPay'],
    ['members/members.service.ts', 'assertMayChangeMember'],
    ['members/member-remove.ts', 'assertMayChangeMember'],
  ])('%s calls %s', (file, fn) => {
    expect(read(file)).toMatch(new RegExp(`await ${fn}\\(`));
  });

  it('corrections guard covers put, remove and acknowledge (three call sites)', () => {
    expect(
      read('attendance/corrections.service.ts').match(
        /await assertSubjectWritable\(/g,
      ),
    ).toHaveLength(3);
  });

  it('enrolment guard covers set, change and end (three call sites)', () => {
    expect(
      read('attendance/enrolments.service.ts').match(
        /await assertSubjectWritable\(/g,
      ),
    ).toHaveLength(3);
  });

  it('members.service gates setActive, changeRole and setManager with decision G', () => {
    expect(
      read('members/members.service.ts').match(
        /await assertMayChangeMember\(/g,
      ),
    ).toHaveLength(3);
  });
});
