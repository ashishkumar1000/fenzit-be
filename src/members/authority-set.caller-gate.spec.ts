import { ConflictException, ForbiddenException } from '@nestjs/common';
import {
  assertCallerInAuthoritySet,
  assertInAuthoritySet,
} from './authority-set';
import {
  TENANT,
  company,
  fakeTx,
  row,
  statusAndCode,
} from './tree-fixture-spec';

describe('authority set — caller gate (assertCallerInAuthoritySet)', () => {
  it('lets the first active admin above a tracked admin change them, and the owner', async () => {
    const { tx } = fakeTx(company());

    await expect(
      assertCallerInAuthoritySet(tx, TENANT, { userId: 'a1' }, 'a3'),
    ).resolves.toBeUndefined();
    await expect(
      assertCallerInAuthoritySet(tx, TENANT, { userId: 'owner' }, 'a3'),
    ).resolves.toBeUndefined();
  });

  it('matches the caller case-insensitively and lets platform staff through', async () => {
    const { tx } = fakeTx(company());

    await expect(
      assertCallerInAuthoritySet(tx, TENANT, { userId: 'A1' }, 'a3'),
    ).resolves.toBeUndefined();
    await expect(
      assertCallerInAuthoritySet(
        tx,
        TENANT,
        { userId: 'staff', platformAdmin: true },
        'a3',
      ),
    ).resolves.toBeUndefined();
  });

  it.each(['a2', 'e1', 'v1'])(
    'refuses %s (outside the authority set) with 403 FORBIDDEN',
    async (callerId) => {
      const { tx } = fakeTx(company());

      const result = await statusAndCode(
        assertCallerInAuthoritySet(tx, TENANT, { userId: callerId }, 'a3'),
      );

      expect(result).toEqual([403, 'FORBIDDEN']);
    },
  );

  it('answers 409 MEMBERSHIP_STATE when nobody can edit the tracked member', async () => {
    const { tx } = fakeTx([
      row('v1', 'viewer', 'e1'),
      row('e1', 'employee', null),
    ]);

    const result = await statusAndCode(
      assertCallerInAuthoritySet(tx, TENANT, { userId: 'owner' }, 'v1'),
    );

    expect(result).toEqual([409, 'MEMBERSHIP_STATE']);
  });

  it('a removed tracked admin answers to the owner only', async () => {
    const { tx } = fakeTx(company({ a3: { status: 'removed' } }));

    await expect(
      assertCallerInAuthoritySet(tx, TENANT, { userId: 'a1' }, 'a3'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      assertCallerInAuthoritySet(tx, TENANT, { userId: 'owner' }, 'a3'),
    ).resolves.toBeUndefined();
  });

  it('does not gate employees, the owner or unknown ids', async () => {
    const { tx } = fakeTx(company());

    for (const subject of ['e2', 'owner', 'ghost']) {
      await expect(
        assertCallerInAuthoritySet(tx, TENANT, { userId: 'a2' }, subject),
      ).resolves.toBeUndefined();
    }
  });
});

describe('assertInAuthoritySet — direct contract', () => {
  it('fails closed on an empty set with 409, naming nobody can edit', () => {
    let thrown: unknown;
    try {
      assertInAuthoritySet([], { userId: 'a1' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConflictException);
    expect((thrown as ConflictException).getResponse()).toMatchObject({
      error_code: 'MEMBERSHIP_STATE',
      message: 'No one can edit this right now',
    });
  });

  it('answers 403 with the authority-set copy when the caller is not in it', () => {
    let thrown: unknown;
    try {
      assertInAuthoritySet(['a1', 'owner'], { userId: 'a2' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ForbiddenException);
    expect((thrown as ForbiddenException).getResponse()).toMatchObject({
      error_code: 'FORBIDDEN',
      message: 'Only the first admin above them or the owner can change this',
    });
  });

  it('lets platform staff and unrestricted subjects (null set) pass', () => {
    expect(() =>
      assertInAuthoritySet([], { userId: 'staff', platformAdmin: true }),
    ).not.toThrow();
    expect(() =>
      assertInAuthoritySet(null, { userId: 'anyone' }),
    ).not.toThrow();
  });
});
