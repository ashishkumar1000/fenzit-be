import type { ValidationArguments } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CreateHolidayDto,
  HolidayDateQueryDto,
  HolidayOfficeScopeConstraint,
  HolidayOverviewQueryDto,
  UpdateHolidayDto,
} from './holiday.dto';

const OFFICE_A = '00000000-0000-4000-8000-0000000000a1';
const OFFICE_B = '00000000-0000-4000-8000-0000000000a2';
const base = { date: '2026-10-02', name: 'Gandhi Jayanti' };

async function errorsFor<T extends object>(
  cls: new () => T,
  plain: Record<string, unknown>,
) {
  const instance = plainToInstance(cls, plain) as T;
  return { instance, errors: await validate(instance) };
}

function props(errors: Array<{ property: string }>): string[] {
  return errors.map((e) => e.property);
}

describe('HolidayOfficeScopeConstraint', () => {
  const constraint = new HolidayOfficeScopeConstraint();
  const args = (object: Record<string, unknown>) =>
    ({ object }) as ValidationArguments;

  it('accepts all (default + empty ids) and offices with a non-empty officeIds list', () => {
    expect(constraint.validate(undefined, args({}))).toBe(true);
    expect(constraint.validate(undefined, args({ scope: 'all' }))).toBe(true);
    expect(
      constraint.validate(undefined, args({ scope: 'all', officeIds: [] })),
    ).toBe(true);
    expect(
      constraint.validate(
        undefined,
        args({ scope: 'offices', officeIds: [OFFICE_A] }),
      ),
    ).toBe(true);
  });

  it('rejects missing dto, unknown scopes, offices without officeIds, and all with officeIds', () => {
    expect(constraint.validate(undefined, undefined)).toBe(false);
    expect(constraint.validate(undefined, args({ scope: 'region' }))).toBe(
      false,
    );
    expect(constraint.validate(undefined, args({ scope: 'offices' }))).toBe(
      false,
    );
    expect(
      constraint.validate(undefined, args({ scope: 'offices', officeIds: [] })),
    ).toBe(false);
    expect(
      constraint.validate(
        undefined,
        args({ scope: 'all', officeIds: [OFFICE_A] }),
      ),
    ).toBe(false);
  });

  it('carries the plain scope message, or the all-scope mismatch message with args', () => {
    expect(constraint.defaultMessage()).toBe(
      "scope 'offices' requires a non-empty officeIds list",
    );
    expect(
      constraint.defaultMessage(
        args({ scope: 'all', officeIds: [OFFICE_A] }) as ValidationArguments,
      ),
    ).toBe('officeIds only apply when the scope is offices');
  });
});

describe('CreateHolidayDto validation', () => {
  it('accepts a minimal holiday and trims name/description', async () => {
    const { instance, errors } = await errorsFor(CreateHolidayDto, {
      ...base,
      name: '  Gandhi Jayanti  ',
      description: '  National holiday  ',
    });
    expect(errors).toHaveLength(0);
    expect(instance.name).toBe('Gandhi Jayanti');
    expect(instance.description).toBe('National holiday');
  });

  it.each(['2026-02-30', '2026-13-01', '02-10-2026', ''])(
    'rejects malformed calendar date %p',
    async (date) => {
      const { errors } = await errorsFor(CreateHolidayDto, { ...base, date });
      expect(props(errors)).toContain('date');
    },
  );

  it('enforces the 80-character name and 280-character description limits', async () => {
    expect(
      (await errorsFor(CreateHolidayDto, { ...base, name: 'a'.repeat(80) }))
        .errors,
    ).toHaveLength(0);
    expect(
      props(
        (
          await errorsFor(CreateHolidayDto, {
            ...base,
            name: 'a'.repeat(81),
          })
        ).errors,
      ),
    ).toContain('name');
    expect(
      (
        await errorsFor(CreateHolidayDto, {
          ...base,
          description: 'a'.repeat(280),
        })
      ).errors,
    ).toHaveLength(0);
    expect(
      props(
        (
          await errorsFor(CreateHolidayDto, {
            ...base,
            description: 'a'.repeat(281),
          })
        ).errors,
      ),
    ).toContain('description');
  });

  it('trims officeIds and accepts a scope=offices holiday with them', async () => {
    const { instance, errors } = await errorsFor(CreateHolidayDto, {
      ...base,
      scope: 'offices',
      officeIds: [`  ${OFFICE_A}  `, OFFICE_B],
    });
    expect(errors).toHaveLength(0);
    expect(instance.officeIds).toEqual([OFFICE_A, OFFICE_B]);
  });

  it('rejects scope=offices without officeIds through the scope check', async () => {
    const { errors } = await errorsFor(CreateHolidayDto, {
      ...base,
      scope: 'offices',
    });
    expect(props(errors)).toContain('scopeCheck');
    expect(
      errors.find((e) => e.property === 'scopeCheck')?.constraints,
    ).toEqual({
      holidayOfficeScope: "scope 'offices' requires a non-empty officeIds list",
    });
  });

  it('rejects an unknown scope and a non-uuid officeId', async () => {
    expect(
      props(
        (await errorsFor(CreateHolidayDto, { ...base, scope: 'region' }))
          .errors,
      ),
    ).toContain('scope');
    expect(
      props(
        (
          await errorsFor(CreateHolidayDto, {
            ...base,
            officeIds: ['not-a-uuid'],
          })
        ).errors,
      ),
    ).toContain('officeIds');
  });

  it('rejects non-empty officeIds on an all-office create, and maps blank descriptions to null', async () => {
    const bad = await errorsFor(CreateHolidayDto, {
      ...base,
      scope: 'all',
      officeIds: [OFFICE_A],
    });
    expect(props(bad.errors)).toContain('scopeCheck');

    const blank = await errorsFor(CreateHolidayDto, {
      ...base,
      description: '   ',
    });
    expect(blank.errors).toHaveLength(0);
    expect(blank.instance.description).toBeNull();
  });

  it('rejects NUL in name or description (Postgres cannot carry it) as a validation error', async () => {
    const badName = await errorsFor(CreateHolidayDto, {
      ...base,
      name: 'Diwali\u0000Night',
    });
    expect(props(badName.errors)).toContain('name');
    const badDesc = await errorsFor(CreateHolidayDto, {
      ...base,
      description: 'Lights\u0000everywhere',
    });
    expect(props(badDesc.errors)).toContain('description');
    // CR/LF stay accepted; the ICS export normalizes them.
    const crlf = await errorsFor(CreateHolidayDto, {
      ...base,
      description: 'Line one\r\nLine two',
    });
    expect(crlf.errors).toHaveLength(0);
  });

  it('rejects explicit null scope/officeIds on create (no silent default coercion)', async () => {
    expect(
      props(
        (await errorsFor(CreateHolidayDto, { ...base, scope: null })).errors,
      ),
    ).toContain('scope');
    expect(
      props(
        (await errorsFor(CreateHolidayDto, { ...base, officeIds: null }))
          .errors,
      ),
    ).toContain('officeIds');
  });

  it('caps officeIds at 200 entries', async () => {
    const many = Array.from({ length: 201 }, (_, i) => {
      const suffix = String(i + 1).padStart(12, '0');
      return `00000000-0000-4000-8000-${suffix}`;
    });
    const { errors } = await errorsFor(CreateHolidayDto, {
      ...base,
      officeIds: many,
    });
    expect(props(errors)).toContain('officeIds');
  });
});

describe('UpdateHolidayDto validation', () => {
  it('accepts an empty patch and non-string description null', async () => {
    expect((await errorsFor(UpdateHolidayDto, {})).errors).toHaveLength(0);
    const cleared = await errorsFor(UpdateHolidayDto, { description: null });
    expect(cleared.errors).toHaveLength(0);
    expect(cleared.instance.description).toBeNull();
  });

  it('trims officeIds and rejects scope=offices without them', async () => {
    const valid = await errorsFor(UpdateHolidayDto, {
      scope: 'offices',
      officeIds: [`  ${OFFICE_A}  `],
    });
    expect(valid.errors).toHaveLength(0);
    expect(valid.instance.officeIds).toEqual([OFFICE_A]);

    const missing = await errorsFor(UpdateHolidayDto, { scope: 'offices' });
    expect(props(missing.errors)).toContain('scopeCheck');
  });

  it('rejects explicit null for non-clearing fields while omitted fields stay valid', async () => {
    for (const field of ['name', 'date', 'scope', 'officeIds']) {
      const { errors } = await errorsFor(UpdateHolidayDto, {
        [field]: null,
      });
      expect(props(errors)).toContain(field);
    }
    // Omitted fields are a valid partial PATCH.
    expect(
      (await errorsFor(UpdateHolidayDto, { name: 'Renamed' })).errors,
    ).toHaveLength(0);
    // Blank description still clears to null.
    const blank = await errorsFor(UpdateHolidayDto, { description: '   ' });
    expect(blank.errors).toHaveLength(0);
    expect(blank.instance.description).toBeNull();
  });

  it('accepts officeIds without scope (existing offices holiday) and rejects all+officeIds', async () => {
    const partial = await errorsFor(UpdateHolidayDto, {
      officeIds: [OFFICE_A],
      name: 'Renamed',
    });
    expect(partial.errors).toHaveLength(0);
    expect(partial.instance.officeIds).toEqual([OFFICE_A]);

    const bad = await errorsFor(UpdateHolidayDto, {
      scope: 'all',
      officeIds: [OFFICE_A],
    });
    expect(props(bad.errors)).toContain('scopeCheck');
    // Empty officeIds with scope all is accepted (FE payload compatibility).
    expect(
      (await errorsFor(UpdateHolidayDto, { scope: 'all', officeIds: [] }))
        .errors,
    ).toHaveLength(0);
  });

  it('rejects NUL in name or description', async () => {
    expect(
      props(
        (await errorsFor(UpdateHolidayDto, { name: 'Diwali\u0000Night' }))
          .errors,
      ),
    ).toContain('name');
    expect(
      props(
        (await errorsFor(UpdateHolidayDto, { description: 'Bad\u0000desc' }))
          .errors,
      ),
    ).toContain('description');
  });

  it('rejects a malformed date when supplied', async () => {
    const { errors } = await errorsFor(UpdateHolidayDto, {
      date: '2026-02-30',
    });
    expect(props(errors)).toContain('date');
  });
});

describe('holiday query DTOs', () => {
  it('impact query requires a real calendar date', async () => {
    expect(
      (await errorsFor(HolidayDateQueryDto, { date: '2026-10-02' })).errors,
    ).toHaveLength(0);
    expect(
      props(
        (await errorsFor(HolidayDateQueryDto, { date: '2026-02-30' })).errors,
      ),
    ).toContain('date');
  });

  it('overview query accepts only a four-digit year', async () => {
    expect(
      (await errorsFor(HolidayOverviewQueryDto, { year: '2026' })).errors,
    ).toHaveLength(0);
    for (const year of ['26', 'abcd', '20266']) {
      expect(
        props((await errorsFor(HolidayOverviewQueryDto, { year })).errors),
      ).toContain('year');
    }
  });
});
