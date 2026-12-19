import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ListNotificationsQueryDto } from './list-notifications-query.dto';
import { MarkReadDto } from './mark-read.dto';

const V4_UUID = '9b2f8c1e-4a3d-4b2c-8d1e-2f3a4b5c6d7e';
const LOOSE_UUID = '00000000-0000-0000-0000-000000000001';

async function errorsFor<T extends object>(
  cls: new () => T,
  plain: Record<string, unknown>,
) {
  const instance = plainToInstance(cls, plain) as T;
  return { instance, errors: await validate(instance) };
}

function constraintKeys(
  errors: Array<{ property: string; constraints?: Record<string, string> }>,
  property: string,
): string[] {
  return Object.keys(
    errors.find((e) => e.property === property)?.constraints ?? {},
  );
}

describe('MarkReadDto validation', () => {
  it('trims padded ids and accepts valid v4 and loose UUIDs', async () => {
    const { instance, errors } = await errorsFor(MarkReadDto, {
      ids: [`  ${V4_UUID}  `, ` ${LOOSE_UUID} `],
    });

    expect(errors).toHaveLength(0);
    expect(instance.ids).toEqual([V4_UUID, LOOSE_UUID]);
  });

  it('accepts exactly 100 ids and rejects 101', async () => {
    const ids = (count: number) =>
      Array.from(
        { length: count },
        (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
      );

    expect(
      (await errorsFor(MarkReadDto, { ids: ids(100) })).errors,
    ).toHaveLength(0);
    const over = await errorsFor(MarkReadDto, { ids: ids(101) });
    expect(constraintKeys(over.errors, 'ids')).toContain('arrayMaxSize');
  });

  it('rejects an empty list and a missing ids field', async () => {
    const empty = await errorsFor(MarkReadDto, { ids: [] });
    expect(constraintKeys(empty.errors, 'ids')).toContain('arrayNotEmpty');

    const missing = await errorsFor(MarkReadDto, {});
    expect(constraintKeys(missing.errors, 'ids')).toContain('isArray');
  });

  it.each([
    ['a mixed bad id', [V4_UUID, 'not-a-uuid']],
    ['a whitespace-only id', ['   ']],
    ['a non-string id', [42]],
    ['a null id', [null]],
  ])('rejects %s with the id-set isUuid rule', async (_label, ids) => {
    const { errors } = await errorsFor(MarkReadDto, { ids });
    expect(constraintKeys(errors, 'ids')).toContain('isUuid');
  });

  it.each([
    ['a string', 'not-an-array'],
    ['a number', 42],
    ['an object', { 0: V4_UUID }],
    ['null', null],
    ['undefined', undefined],
  ])('rejects %s instead of an id array', async (_label, ids) => {
    const { errors } = await errorsFor(MarkReadDto, { ids });
    expect(constraintKeys(errors, 'ids')).toContain('isArray');
  });
});

describe('ListNotificationsQueryDto validation', () => {
  it('accepts an empty query', async () => {
    expect(
      (await errorsFor(ListNotificationsQueryDto, {})).errors,
    ).toHaveLength(0);
  });

  it('trims a padded cursor and treats a whitespace-only cursor as absent', async () => {
    const padded = await errorsFor(ListNotificationsQueryDto, {
      cursor: '  page-2  ',
    });
    expect(padded.errors).toHaveLength(0);
    expect(padded.instance.cursor).toBe('page-2');

    const blank = await errorsFor(ListNotificationsQueryDto, {
      cursor: '   ',
    });
    expect(blank.errors).toHaveLength(0);
    expect(blank.instance.cursor).toBeUndefined();
  });

  it('caps the cursor at 512 characters and requires a string', async () => {
    expect(
      (
        await errorsFor(ListNotificationsQueryDto, {
          cursor: 'a'.repeat(512),
        })
      ).errors,
    ).toHaveLength(0);

    const tooLong = await errorsFor(ListNotificationsQueryDto, {
      cursor: 'a'.repeat(513),
    });
    expect(constraintKeys(tooLong.errors, 'cursor')).toContain('maxLength');

    const nonString = await errorsFor(ListNotificationsQueryDto, {
      cursor: 42,
    });
    expect(constraintKeys(nonString.errors, 'cursor')).toContain('isString');
  });

  it('coerces a numeric-string limit to a number', async () => {
    const { instance, errors } = await errorsFor(ListNotificationsQueryDto, {
      limit: '20',
    });

    expect(errors).toHaveLength(0);
    expect(instance.limit).toBe(20);
  });

  it.each([1, 50, '1', '50'])(
    'accepts the boundary limit %p',
    async (limit) => {
      expect(
        (await errorsFor(ListNotificationsQueryDto, { limit })).errors,
      ).toHaveLength(0);
    },
  );

  it.each([
    ['0', 'min'],
    ['51', 'max'],
    ['1.5', 'isInt'],
    ['abc', 'isInt'],
    [-1, 'min'],
  ])(
    'rejects out-of-range or non-integer limit %p via %s',
    async (limit, rule) => {
      const { errors } = await errorsFor(ListNotificationsQueryDto, { limit });
      expect(constraintKeys(errors, 'limit')).toContain(rule);
    },
  );
});
