import { assertMayEditPay } from './write-guard';
import {
  TENANT,
  company,
  fakeSupabase,
  fakeTx,
  statusAndCode,
  type Row,
} from './tree-fixture-spec';

/**
 * Plan 28-20, pay targets are active members only. As a tester: a removed,
 * deactivated or invited subject must be refused with plain copy whoever asks,
 * an active one is judged by the normal authority rules, and the owner rule
 * (403 ATTENDANCE_NOT_TRACKED) still answers first.
 */
const NOT_ACTIVE: [number, string] = [422, 'VALIDATION_ERROR'];
const NOT_TRACKED: [number, string] = [403, 'ATTENDANCE_NOT_TRACKED'];
const FORBIDDEN: [number, string] = [403, 'FORBIDDEN'];

type Source = 'pg' | 'postgrest';

function guard(
  source: Source,
  rows: Row[],
  caller: string,
  subject: string,
  opts: { allowOwner?: boolean; requireActive?: boolean } = {
    requireActive: true,
  },
  platformAdmin = false,
) {
  const c = { userId: caller, platformAdmin };
  const src = source === 'pg' ? fakeTx(rows).tx : fakeSupabase(rows).client;
  return assertMayEditPay(src, TENANT, c, subject, opts);
}

describe.each<Source>(['pg', 'postgrest'])(
  'assertMayEditPay requireActive via %s',
  (source) => {
    describe.each(['removed', 'deactivated', 'invited'])(
      'a %s subject',
      (status) => {
        const rows = () => company({ e2: { status: status as Row['status'] } });

        it.each([
          ['the owner', 'owner'],
          ['their first admin', 'a3'],
          ['an unrelated admin', 'a2'],
          ['the subject themself', 'e2'],
        ])('is refused for %s with the plain copy', async (_n, caller) => {
          expect(
            await statusAndCode(guard(source, rows(), caller, 'e2')),
          ).toEqual(NOT_ACTIVE);
        });

        it('is refused for platform staff too', async () => {
          expect(
            await statusAndCode(
              guard(
                source,
                rows(),
                'staff',
                'e2',
                { requireActive: true },
                true,
              ),
            ),
          ).toEqual(NOT_ACTIVE);
        });

        it('carries the exact copy', async () => {
          await expect(
            guard(source, rows(), 'owner', 'e2'),
          ).rejects.toMatchObject({
            response: { message: 'This person is not an active employee.' },
          });
        });

        it('is only refused when requireActive is set (other writes unchanged)', async () => {
          expect(
            await statusAndCode(guard(source, rows(), 'owner', 'e2', {})),
          ).toBe('ok');
        });
      },
    );

    it('a removed tracked admin subject is refused as inactive for an in-authority caller', async () => {
      const rows = company({ a3: { status: 'removed', manager_id: null } });
      expect(await statusAndCode(guard(source, rows, 'owner', 'a3'))).toEqual(
        NOT_ACTIVE,
      );
    });

    it('an out-of-authority caller gets 403 for a removed tracked subject, not the status', async () => {
      const rows = company({ a3: { status: 'removed' } });
      expect(await statusAndCode(guard(source, rows, 'a2', 'a3'))).toEqual(
        FORBIDDEN,
      );
      // The owner is in authority, so still learns the subject is inactive.
      expect(await statusAndCode(guard(source, rows, 'owner', 'a3'))).toEqual(
        NOT_ACTIVE,
      );
    });

    it('an active employee passes for anyone who reaches them', async () => {
      expect(await statusAndCode(guard(source, company(), 'a2', 'e2'))).toBe(
        'ok',
      );
    });

    it('an active tracked admin is still judged by the authority rules', async () => {
      expect(await statusAndCode(guard(source, company(), 'a1', 'a3'))).toBe(
        'ok',
      );
      expect(await statusAndCode(guard(source, company(), 'a2', 'a3'))).toEqual(
        FORBIDDEN,
      );
    });

    it('the owner as subject is still 403 ATTENDANCE_NOT_TRACKED, even when the owner row is not active', async () => {
      expect(
        await statusAndCode(guard(source, company(), 'a1', 'owner')),
      ).toEqual(NOT_TRACKED);
      const rows = company({ owner: { status: 'removed' } });
      expect(await statusAndCode(guard(source, rows, 'a1', 'owner'))).toEqual(
        NOT_TRACKED,
      );
    });

    it('subject id case is not significant', async () => {
      const rows = company({ e2: { status: 'removed' } });
      expect(await statusAndCode(guard(source, rows, 'owner', 'E2'))).toEqual(
        NOT_ACTIVE,
      );
    });
  },
);
