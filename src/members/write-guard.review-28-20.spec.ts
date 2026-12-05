import * as fs from 'fs';
import * as path from 'path';
import { assertMayEditPay } from './write-guard';
import {
  TENANT,
  company,
  fakeSupabase,
  fakeTx,
  row,
  statusAndCode,
} from './tree-fixture-spec';

/** Review fixes (28-20): owner profile edits, big-company paging, resolver scope. */
describe('assertMayEditPay allowOwner (employment fields)', () => {
  const peer = { userId: 'a1', platformAdmin: false };

  it.each(['pg', 'postgrest'] as const)(
    'refuses a write that targets the owner by default (%s)',
    async (source) => {
      const src =
        source === 'pg' ? fakeTx(company()).tx : fakeSupabase(company()).client;
      expect(
        await statusAndCode(assertMayEditPay(src, TENANT, peer, 'owner')),
      ).toEqual([403, 'ATTENDANCE_NOT_TRACKED']);
    },
  );

  it('lets a profile write reach the owner with allowOwner, as before 28-20', async () => {
    const { tx } = fakeTx(company());
    await expect(
      assertMayEditPay(tx, TENANT, peer, 'owner', { allowOwner: true }),
    ).resolves.toBeUndefined();
  });

  it('allowOwner never loosens the rule for a tracked admin', async () => {
    const { tx } = fakeTx(company());
    expect(
      await statusAndCode(
        assertMayEditPay(
          tx,
          TENANT,
          { userId: 'a2', platformAdmin: false },
          'a3',
          { allowOwner: true },
        ),
      ),
    ).toEqual([403, 'FORBIDDEN']);
  });
});

describe('the PostgREST tree loader pages past 1000 rows', () => {
  it('sees an admin whose row sits beyond the first page', async () => {
    const filler = Array.from({ length: 1200 }, (_, i) =>
      row(`z${String(i).padStart(4, '0')}`, 'employee', 'owner'),
    );
    // a-late sorts after the filler; it only exists on page two.
    const rows = [
      row('owner', 'company_admin', null, { is_owner: true }),
      ...filler,
      row('zz-admin', 'company_admin', 'owner'),
    ];
    const { client } = fakeSupabase(rows);
    // Owner is the only authority for zz-admin; a missing row would pass a stranger.
    expect(
      await statusAndCode(
        assertMayEditPay(
          client,
          TENANT,
          { userId: 'z0001', platformAdmin: false },
          'zz-admin',
        ),
      ),
    ).toEqual([403, 'FORBIDDEN']);
  });
});

describe('leave paths never call the shared (job) approver resolver', () => {
  const dir = path.resolve(__dirname, '../attendance');
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^leave.*\.ts$/.test(f) && !f.endsWith('spec.ts'));

  it('finds the leave files', () => {
    expect(files.length).toBeGreaterThan(3);
  });

  it.each(files)('%s', (f) => {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    expect(src).not.toMatch(/\bresolveApprovers(WithTree)?\(/);
  });
});
