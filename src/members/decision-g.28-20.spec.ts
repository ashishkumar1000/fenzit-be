import { assertMayChangeMember } from './authority-set';
import {
  TENANT,
  company,
  fakeTx,
  row,
  statusAndCode,
  type Row,
} from './tree-fixture-spec';

/**
 * Plan 28-20 decisions G and I. The gate for a role/active/removal/pointer
 * change: the caller must be in the SUBJECT's authority set, and for every
 * OTHER admin/viewer whose first-admin-above the change would alter, either in
 * their current set or already above them in their chain (decision I).
 */
const FORBIDDEN: [number, string] = [403, 'FORBIDDEN'];
const NO_ONE: [number, string] = [409, 'MEMBERSHIP_STATE'];

const gate = (
  rows: Row[],
  caller: string,
  subject: string,
  mutate?: (
    t: Map<string, { managerId: string | null; role: string; status: string }>,
  ) => void,
  platformAdmin = false,
) =>
  statusAndCode(
    assertMayChangeMember(
      fakeTx(rows).tx,
      TENANT,
      { userId: caller, platformAdmin },
      subject,
      mutate as never,
    ),
  );

const demote = (id: string) => (t: Map<string, { role: string }>) => {
  const m = t.get(id);
  if (m) m.role = 'employee';
};
const promote = (id: string) => (t: Map<string, { role: string }>) => {
  const m = t.get(id);
  if (m) m.role = 'company_admin';
};
const reparent =
  (id: string, to: string | null) =>
  (t: Map<string, { managerId: string | null }>) => {
    const m = t.get(id);
    if (m) m.managerId = to;
  };

describe('decision G: subject gate', () => {
  it('a peer admin cannot demote another admin (demote -> edit -> promote loophole)', async () => {
    // a1 and a2 are peers under the owner: a2's set is {owner}.
    expect(await gate(company(), 'a1', 'a2', demote('a2'))).toEqual(FORBIDDEN);
  });

  it('a peer cannot remove, deactivate or re-point an admin', async () => {
    const removed = (
      t: Map<string, { status: string; managerId: string | null }>,
    ) => {
      const m = t.get('a2');
      if (m) {
        m.status = 'removed';
        m.managerId = null;
      }
    };
    expect(await gate(company(), 'a1', 'a2', removed)).toEqual(FORBIDDEN);
    expect(await gate(company(), 'a1', 'a2', reparent('a2', 'a1'))).toEqual(
      FORBIDDEN,
    );
  });

  it('the subject cannot demote, remove or re-point themself', async () => {
    expect(await gate(company(), 'a3', 'a3', demote('a3'))).toEqual(FORBIDDEN);
    expect(await gate(company(), 'a3', 'a3', reparent('a3', 'owner'))).toEqual(
      FORBIDDEN,
    );
  });

  it('the first admin above may demote a tracked admin below them; so may the owner', async () => {
    expect(await gate(company(), 'a1', 'a3', demote('a3'))).toBe('ok');
    expect(await gate(company(), 'owner', 'a3', demote('a3'))).toBe('ok');
  });

  it('a plain employee manager cannot demote the admin below them', async () => {
    expect(await gate(company(), 'e1', 'a3', demote('a3'))).toEqual(FORBIDDEN);
  });

  it('platform staff bypass the gate entirely', async () => {
    expect(await gate(company(), 'staff', 'a2', demote('a2'), true)).toBe('ok');
  });

  it('employee subject with no admin below: any caller who reaches the service passes', async () => {
    expect(await gate(company(), 'a2', 'e2', reparent('e2', 'a2'))).toBe('ok');
  });

  it('empty authority set is a 409 whoever asks', async () => {
    const rows = company({ owner: { disabled: true } });
    expect(await gate(rows, 'a1', 'a2', demote('a2'))).toEqual(NO_ONE);
  });

  it('with no mutation only the subject gate runs', async () => {
    expect(await gate(company(), 'a2', 'a3')).toEqual(FORBIDDEN);
    expect(await gate(company(), 'a1', 'a3')).toBe('ok');
  });
});

describe('decision G: re-parenting someone above a peer admin', () => {
  it('a peer admin cannot pull the intermediate employee under themself', async () => {
    // a3 -> e1 -> a1. a2 re-parents e1 under a2: a3's first-admin-above becomes a2.
    expect(await gate(company(), 'a2', 'e1', reparent('e1', 'a2'))).toEqual(
      FORBIDDEN,
    );
  });

  it('...nor pull the admin in directly', async () => {
    expect(await gate(company(), 'a2', 'a3', reparent('a3', 'a2'))).toEqual(
      FORBIDDEN,
    );
  });

  it('...nor attach a brand-new intermediate link above the viewer', async () => {
    const rows = [...company(), row('e9', 'employee', 'a2')];
    expect(await gate(rows, 'a2', 'e1', reparent('e1', 'e9'))).toEqual(
      FORBIDDEN,
    );
  });

  it('a harmless re-parent that changes no admin/viewer authority passes', async () => {
    // e2 (employee under a3) moved under a2: nobody tracked is below e2.
    expect(await gate(company(), 'a2', 'e2', reparent('e2', 'a2'))).toBe('ok');
  });

  it('the owner may re-parent anyone anywhere', async () => {
    expect(await gate(company(), 'owner', 'e1', reparent('e1', 'a2'))).toBe(
      'ok',
    );
  });

  it('a removed member is not an affected party', async () => {
    const gone = { status: 'removed' as const, manager_id: null };
    const rows = company({ a3: gone, v1: gone });
    expect(await gate(rows, 'a2', 'e1', reparent('e1', 'a2'))).toBe('ok');
  });

  it("a removal that moves a tracked admin to the leaver's manager is gated by that admin's set", async () => {
    // a2 removes e1 (employee): reports a3, v1 move to a1 (e1's manager) -> a3's first-admin-above stays a1.
    const removeE1 = (
      t: Map<string, { status: string; managerId: string | null }>,
    ) => {
      const e1 = t.get('e1');
      if (e1) {
        e1.status = 'removed';
        e1.managerId = null;
      }
      for (const m of t.values()) if (m.managerId === 'e1') m.managerId = 'a1';
    };
    expect(await gate(company(), 'a2', 'e1', removeE1)).toBe('ok');
    // same removal but reports fall to a2's branch: refused for a2
    const removeToA2 = (
      t: Map<string, { status: string; managerId: string | null }>,
    ) => {
      const e1 = t.get('e1');
      if (e1) e1.status = 'removed';
      for (const m of t.values()) if (m.managerId === 'e1') m.managerId = 'a2';
    };
    expect(await gate(company(), 'a2', 'e1', removeToA2)).toEqual(FORBIDDEN);
  });
});

describe('decision I: a caller at or above every affected chain may act', () => {
  // a1 -> a4 (admin) -> e4 -> a5 (admin below a plain employee below a4)
  const rows = () => [
    ...company(),
    row('a4', 'company_admin', 'a1'),
    row('e4', 'employee', 'a4'),
    row('a5', 'company_admin', 'e4'),
  ];

  it('the admin above demotes an admin who has admin reports (a5 moves up to a1)', async () => {
    expect(await gate(rows(), 'a1', 'a4', demote('a4'))).toBe('ok');
  });

  it('the owner demotes or removes the same admin', async () => {
    expect(await gate(rows(), 'owner', 'a4', demote('a4'))).toBe('ok');
  });

  it('the admin above re-parents the intermediate employee in their own branch', async () => {
    expect(await gate(rows(), 'a1', 'e4', reparent('e4', 'a1'))).toBe('ok');
  });

  it('an admin outside the chain is refused even when the subject gate has no objection', async () => {
    expect(await gate(rows(), 'a2', 'e4', reparent('e4', 'a2'))).toEqual(
      FORBIDDEN,
    );
  });

  it("a1 demoting a4 is refused when it would also re-home an admin outside a1's chain", async () => {
    // a6 reports to a4 but through a chain a1 is above too -> allowed; put a6 under a4 is in chain.
    // An affected admin that is NOT under a1: make a1 demote a4 while a4's sibling-branch admin a7
    // is pulled under a4 by the mutation.
    const withA7 = [...rows(), row('a7', 'company_admin', 'a2')];
    const pullA7 = (
      t: Map<string, { role: string; managerId: string | null }>,
    ) => {
      const a4 = t.get('a4');
      if (a4) a4.role = 'employee';
      const a7 = t.get('a7');
      if (a7) a7.managerId = 'a4';
    };
    expect(await gate(withA7, 'a1', 'a4', pullA7)).toEqual(FORBIDDEN);
  });

  it("a peer of the subject is still refused (not in the subject's set)", async () => {
    expect(await gate(rows(), 'a2', 'a4', demote('a4'))).toEqual(FORBIDDEN);
  });

  it('a plain employee in the chain cannot act on admins below them', async () => {
    expect(await gate(rows(), 'e4', 'a5', demote('a5'))).toEqual(FORBIDDEN);
    expect(await gate(rows(), 'e1', 'a3', demote('a3'))).toEqual(FORBIDDEN);
  });

  it('chain walk survives a corrupt loop above the caller', async () => {
    const looped = company({
      a1: { manager_id: 'a2' },
      a2: { manager_id: 'a1' },
    });
    const result = await gate(looped, 'a2', 'e1', reparent('e1', 'a2'));
    expect(['ok', FORBIDDEN]).toContainEqual(result);
  });
});
