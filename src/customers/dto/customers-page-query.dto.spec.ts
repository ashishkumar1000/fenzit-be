import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { CustomersPageQueryDto } from './customers-page-query.dto';

async function errorsFor(input: Record<string, unknown>) {
  const dto = plainToInstance(CustomersPageQueryDto, input);
  return validate(dto);
}

function propertiesWithErrors(errors: ValidationError[]): string[] {
  return errors.map((e) => e.property);
}

describe('CustomersPageQueryDto', () => {
  it('accepts an empty query (all defaults are optional)', async () => {
    expect(await errorsFor({})).toEqual([]);
  });

  it('coerces page and pageSize from query strings', async () => {
    const dto = plainToInstance(CustomersPageQueryDto, {
      page: '2',
      pageSize: '25',
    });
    expect(dto.page).toBe(2);
    expect(dto.pageSize).toBe(25);
    expect(await validate(dto)).toEqual([]);
  });

  it.each([
    ['page 0', { page: '0' }, 'page'],
    ['negative page', { page: '-1' }, 'page'],
    ['fractional page', { page: '1.5' }, 'page'],
    ['pageSize over 100', { pageSize: '101' }, 'pageSize'],
    ['pageSize 0', { pageSize: '0' }, 'pageSize'],
    ['empty search', { search: '' }, 'search'],
    ['search over 80 chars', { search: 'a'.repeat(81) }, 'search'],
    ['unknown filter', { filter: 'vip' }, 'filter'],
    ['unknown sort', { sort: 'name' }, 'sort'],
  ])('refuses %s', async (_label, input, field) => {
    expect(propertiesWithErrors(await errorsFor(input))).toContain(field);
  });

  it.each([
    ['pageSize 1', { pageSize: '1' }],
    ['pageSize 100', { pageSize: '100' }],
    ['search exactly 80 chars', { search: 'a'.repeat(80) }],
    ['new filter', { filter: 'new' }],
    ['single filter', { filter: 'single' }],
    ['repeat filter', { filter: 'repeat' }],
    ['recent_activity sort', { sort: 'recent_activity' }],
  ])('accepts %s', async (_label, input) => {
    expect(await errorsFor(input)).toEqual([]);
  });
});
