import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { OwnPendingQueryDto } from './own-pending-query.dto';

async function errorsFor(input: Record<string, unknown>) {
  const dto = plainToInstance(OwnPendingQueryDto, input);
  return validate(dto);
}

describe('OwnPendingQueryDto', () => {
  it('accepts an empty query', async () => {
    expect(await errorsFor({})).toEqual([]);
  });

  it('coerces limit from the query string and trims a blank cursor to empty', () => {
    const dto = plainToInstance(OwnPendingQueryDto, {
      limit: '20',
      cursor: '   ',
    });
    expect(dto.limit).toBe(20);
    expect(dto.cursor).toBe('');
  });

  it.each([
    ['limit 0', { limit: '0' }, 'limit'],
    ['limit 51', { limit: '51' }, 'limit'],
    ['non-numeric limit', { limit: 'x' }, 'limit'],
    ['cursor over 512 chars', { cursor: 'a'.repeat(513) }, 'cursor'],
  ])('refuses %s', async (_label, input, field) => {
    const errors = await errorsFor(input);
    expect(errors.map((e) => e.property)).toContain(field);
  });
});
