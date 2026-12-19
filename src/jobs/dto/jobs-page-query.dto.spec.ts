import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { JobsPageQueryDto } from './jobs-page-query.dto';

async function errorsFor(input: Record<string, unknown>) {
  const dto = plainToInstance(JobsPageQueryDto, input);
  return validate(dto);
}

function fields(errors: ValidationError[]): string[] {
  return errors.map((e) => e.property);
}

describe('JobsPageQueryDto', () => {
  it('accepts an empty query', async () => {
    expect(await errorsFor({})).toEqual([]);
  });

  it('coerces page and pageSize from query strings', () => {
    const dto = plainToInstance(JobsPageQueryDto, {
      page: '3',
      pageSize: '100',
    });
    expect(dto.page).toBe(3);
    expect(dto.pageSize).toBe(100);
  });

  it.each([
    ['page 0', { page: '0' }, 'page'],
    ['page over 10000', { page: '10001' }, 'page'],
    ['pageSize over 100', { pageSize: '101' }, 'pageSize'],
    ['empty search', { search: '' }, 'search'],
    ['search over 80 chars', { search: 'a'.repeat(81) }, 'search'],
    ['unknown status', { status: 'lost' }, 'status'],
    ['malformed skill id', { skillId: 'not-a-uuid' }, 'skillId'],
    ['malformed technician id', { technicianId: 'not-a-uuid' }, 'technicianId'],
    ['unknown priority', { priority: 'high' }, 'priority'],
    ['unknown sort', { sort: 'oldest' }, 'sort'],
  ])('refuses %s', async (_label, input, field) => {
    expect(fields(await errorsFor(input))).toContain(field);
  });

  it.each([
    ['latest sort', { sort: 'latest' }],
    ['soonest sort', { sort: 'soonest' }],
    ['valid status', { status: 'scheduled' }],
    ['valid priority', { priority: 'urgent' }],
    [
      'valid uuid filters',
      {
        skillId: '11111111-1111-4111-8111-111111111111',
        technicianId: '22222222-2222-4222-8222-222222222222',
      },
    ],
  ])('accepts %s', async (_label, input) => {
    expect(await errorsFor(input)).toEqual([]);
  });
});
