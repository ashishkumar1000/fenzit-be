import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { InviteMemberDto } from './invite-member.dto';

const LOOSE_UUID = '00000000-0000-0000-0000-000000000001';
const V4_UUID = '9b2f8c1e-4a3d-4b2c-8d1e-2f3a4b5c6d7e';

async function errorsFor(plain: Record<string, unknown>) {
  const instance = plainToInstance(InviteMemberDto, plain);
  return { instance, errors: await validate(instance) };
}

function constraintsOf(
  errors: Array<{ property: string; constraints?: Record<string, string> }>,
  property: string,
): Record<string, string> | undefined {
  return errors.find((e) => e.property === property)?.constraints;
}

describe('InviteMemberDto validation', () => {
  const base = {
    countryCode: '+91',
    phoneNumber: '9876543210',
    name: 'Ravi Kumar',
  };

  it('accepts a minimal invite', async () => {
    expect((await errorsFor(base)).errors).toHaveLength(0);
  });

  it.each(['+1', '+44', '+1234'])(
    'accepts dial code %s',
    async (countryCode) => {
      expect((await errorsFor({ ...base, countryCode })).errors).toHaveLength(
        0,
      );
    },
  );

  it.each(['91', '+', '+12345', '+1a', ''])(
    'rejects malformed dial code %p',
    async (countryCode) => {
      const { errors } = await errorsFor({ ...base, countryCode });
      expect(constraintsOf(errors, 'countryCode')).toEqual({
        matches: 'countryCode must be a valid dial code (e.g. +91)',
      });
    },
  );

  it('enforces phoneNumber as 6..15 digits', async () => {
    expect(
      (await errorsFor({ ...base, phoneNumber: '123456' })).errors,
    ).toHaveLength(0);
    expect(
      (await errorsFor({ ...base, phoneNumber: '123456789012345' })).errors,
    ).toHaveLength(0);
    for (const phoneNumber of ['12345', '1234567890123456', '98765abcde']) {
      const { errors } = await errorsFor({ ...base, phoneNumber });
      expect(constraintsOf(errors, 'phoneNumber')).toEqual({
        matches: 'phoneNumber must be 6–15 digits',
      });
    }
  });

  it('rejects an empty or non-string name', async () => {
    expect(
      (await errorsFor({ ...base, name: '' })).errors.some(
        (e) => e.property === 'name',
      ),
    ).toBe(true);
    expect(
      (await errorsFor({ ...base, name: 42 })).errors.some(
        (e) => e.property === 'name',
      ),
    ).toBe(true);
  });

  it('trims a padded name and rejects a whitespace-only name after trim', async () => {
    const padded = await errorsFor({ ...base, name: '  Ravi Kumar  ' });
    expect(padded.errors).toHaveLength(0);
    expect(padded.instance.name).toBe('Ravi Kumar');

    const blank = await errorsFor({ ...base, name: '   ' });
    expect(constraintsOf(blank.errors, 'name')).toEqual({
      minLength: 'name must not be blank',
    });
  });

  it('caps the name at 80 characters like the invite dialog and bulk import', async () => {
    expect(
      (await errorsFor({ ...base, name: 'a'.repeat(80) })).errors,
    ).toHaveLength(0);
    const tooLong = await errorsFor({ ...base, name: 'a'.repeat(81) });
    expect(constraintsOf(tooLong.errors, 'name')).toEqual({
      maxLength: 'name must be 80 characters or fewer',
    });
  });

  it('accepts only company_admin, employee or viewer as role', async () => {
    for (const role of ['company_admin', 'employee', 'viewer']) {
      expect((await errorsFor({ ...base, role })).errors).toHaveLength(0);
    }
    const platform = await errorsFor({ ...base, role: 'platform_admin' });
    expect(constraintsOf(platform.errors, 'role')).toEqual({
      isIn: 'role must be company_admin, employee or viewer',
    });
    expect(
      (await errorsFor({ ...base, role: 'superuser' })).errors.some(
        (e) => e.property === 'role',
      ),
    ).toBe(true);
  });

  it('skips skillIds validation when omitted and accepts empty/loose UUID lists', async () => {
    expect((await errorsFor(base)).errors).toHaveLength(0);
    expect((await errorsFor({ ...base, skillIds: [] })).errors).toHaveLength(0);
    expect(
      (await errorsFor({ ...base, skillIds: [V4_UUID, LOOSE_UUID] })).errors,
    ).toHaveLength(0);
  });

  it('rejects non-array or null skillIds, duplicates and bad UUIDs', async () => {
    for (const skillIds of [null, 'abc', 42]) {
      expect(
        (await errorsFor({ ...base, skillIds })).errors.some(
          (e) => e.property === 'skillIds',
        ),
      ).toBe(true);
    }
    const duplicate = await errorsFor({
      ...base,
      skillIds: [V4_UUID, V4_UUID],
    });
    expect(constraintsOf(duplicate.errors, 'skillIds')).toEqual({
      arrayUnique: 'Skill IDs must be unique',
    });
    const badUuid = await errorsFor({ ...base, skillIds: ['not-a-uuid'] });
    expect(constraintsOf(badUuid.errors, 'skillIds')).toEqual({
      isUuid: 'Each skill ID must be a valid UUID',
    });
  });

  it('caps skillIds at 20 entries', async () => {
    const many = Array.from(
      { length: 21 },
      (_, i) => `9b2f8c1e-4a3d-4b2c-8d1e-${String(i).padStart(12, '0')}`,
    );
    const { errors } = await errorsFor({ ...base, skillIds: many });
    expect(constraintsOf(errors, 'skillIds')).toEqual({
      arrayMaxSize: 'At most 20 skill IDs are allowed',
    });
  });

  it('accepts an optional loose UUID managerId and rejects malformed values', async () => {
    expect(
      (await errorsFor({ ...base, managerId: LOOSE_UUID })).errors,
    ).toHaveLength(0);
    const bad = await errorsFor({ ...base, managerId: 'not-a-uuid' });
    expect(constraintsOf(bad.errors, 'managerId')).toEqual({
      isUuid: 'managerId must be a valid UUID',
    });
  });
});
