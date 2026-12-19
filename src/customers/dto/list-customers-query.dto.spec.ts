import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { ListCustomersQueryDto } from './list-customers-query.dto';

async function errorsFor(input: Record<string, unknown>) {
  const dto = plainToInstance(ListCustomersQueryDto, input);
  return validate(dto);
}

function fields(errors: ValidationError[]): string[] {
  return errors.map((e) => e.property);
}

describe('ListCustomersQueryDto', () => {
  it('accepts an empty query', async () => {
    expect(await errorsFor({})).toEqual([]);
  });

  it('trims q and drops surrounding whitespace only', async () => {
    const dto = plainToInstance(ListCustomersQueryDto, { q: '  priya  ' });
    expect(dto.q).toBe('priya');
    expect(await validate(dto)).toEqual([]);
  });

  it('trims a whitespace q to empty and validates it (service treats it as no filter)', async () => {
    const dto = plainToInstance(ListCustomersQueryDto, { q: '   ' });
    expect(dto.q).toBe('');
    expect(await validate(dto)).toEqual([]);
  });

  it('turns a blank cursor into undefined', async () => {
    const dto = plainToInstance(ListCustomersQueryDto, { cursor: '   ' });
    expect(dto.cursor).toBeUndefined();
    expect(await validate(dto)).toEqual([]);
  });

  it('coerces limit from the query string', async () => {
    const dto = plainToInstance(ListCustomersQueryDto, { limit: '50' });
    expect(dto.limit).toBe(50);
    expect(await validate(dto)).toEqual([]);
  });

  it.each([
    ['q over 100 chars', { q: 'a'.repeat(101) }, 'q'],
    ['cursor over 512 chars', { cursor: 'a'.repeat(513) }, 'cursor'],
    ['limit 0', { limit: '0' }, 'limit'],
    ['limit 51', { limit: '51' }, 'limit'],
    ['non-numeric limit', { limit: 'many' }, 'limit'],
  ])('refuses %s', async (_label, input, field) => {
    expect(fields(await errorsFor(input))).toContain(field);
  });

  it.each([
    ['limit 1', '1'],
    ['limit 50', '50'],
  ])('accepts %s', async (_label, limit) => {
    expect(await errorsFor({ limit })).toEqual([]);
  });
});
