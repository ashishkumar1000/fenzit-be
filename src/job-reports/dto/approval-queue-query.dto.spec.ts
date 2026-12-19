import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { ApprovalQueueQueryDto } from './approval-queue-query.dto';

async function errorsFor(input: Record<string, unknown>) {
  const dto = plainToInstance(ApprovalQueueQueryDto, input);
  return validate(dto);
}

function fields(errors: ValidationError[]): string[] {
  return errors.map((e) => e.property);
}

describe('ApprovalQueueQueryDto', () => {
  it('accepts an empty query', async () => {
    expect(await errorsFor({})).toEqual([]);
  });

  it('coerces olderThanHours and limit from query strings', () => {
    const dto = plainToInstance(ApprovalQueueQueryDto, {
      olderThanHours: '24',
      limit: '50',
    });
    expect(dto.olderThanHours).toBe(24);
    expect(dto.limit).toBe(50);
    expect(dto.cursor).toBeUndefined();
  });

  it('trims cursor; a blank cursor stays a harmless empty string', async () => {
    const trimmed = plainToInstance(ApprovalQueueQueryDto, {
      cursor: '  abc  ',
    });
    expect(trimmed.cursor).toBe('abc');
    const blank = plainToInstance(ApprovalQueueQueryDto, { cursor: '   ' });
    expect(blank.cursor).toBe('');
    expect(fields(await validate(blank))).toEqual([]);
  });

  it.each([
    ['malformed employee id', { employeeId: 'not-a-uuid' }, 'employeeId'],
    ['olderThanHours 0', { olderThanHours: '0' }, 'olderThanHours'],
    ['olderThanHours 8761', { olderThanHours: '8761' }, 'olderThanHours'],
    ['non-numeric olderThanHours', { olderThanHours: 'a' }, 'olderThanHours'],
    ['cursor over 512 chars', { cursor: 'a'.repeat(513) }, 'cursor'],
    ['limit 0', { limit: '0' }, 'limit'],
    ['limit 51', { limit: '51' }, 'limit'],
  ])('refuses %s', async (_label, input, field) => {
    expect(fields(await errorsFor(input))).toContain(field);
  });

  it('accepts the boundary values (olderThanHours 1/8760, limit 1/50)', async () => {
    expect(await errorsFor({ olderThanHours: '1', limit: '1' })).toEqual([]);
    expect(await errorsFor({ olderThanHours: '8760', limit: '50' })).toEqual(
      [],
    );
  });
});
