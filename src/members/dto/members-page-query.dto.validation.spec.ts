import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { VALIDATION_PIPE_OPTIONS } from '../../common/validation-pipe-options';
import { MembersPageQueryDto } from './members-page-query.dto';

const pipe = new ValidationPipe(VALIDATION_PIPE_OPTIONS);

async function transform(query: Record<string, unknown>) {
  const dto = (await pipe.transform(query, {
    type: 'query',
    metatype: MembersPageQueryDto,
  })) as MembersPageQueryDto;
  return dto;
}

describe('MembersPageQueryDto — query-string contract', () => {
  it('turns string paging params into numbers and defaults the rest', async () => {
    const dto = await transform({ page: '2', pageSize: '25' });

    expect(dto).toMatchObject({ page: 2, pageSize: 25 });
  });

  it('accepts every documented filter and sort value', async () => {
    await expect(
      transform({
        page: '1',
        pageSize: '100',
        search: 'amit',
        status: 'deactivated',
        role: 'viewer',
        jobSetting: 'approval',
        sort: 'code_za',
      }),
    ).resolves.toMatchObject({
      page: 1,
      pageSize: 100,
      search: 'amit',
      status: 'deactivated',
      role: 'viewer',
      jobSetting: 'approval',
      sort: 'code_za',
    });
  });

  it.each([
    ['page 0', { page: '0' }],
    ['pageSize 0', { pageSize: '0' }],
    ['pageSize over 100', { pageSize: '101' }],
    ['non-integer page', { page: '1.5' }],
    ['empty search', { search: '' }],
    ['search over 80 chars', { search: 'a'.repeat(81) }],
    ['unknown status', { status: 'removed' }],
    ['unknown role', { role: 'superadmin' }],
    ['unknown jobSetting', { jobSetting: 'always' }],
    ['unknown sort', { sort: 'random' }],
  ])('refuses %s with 422', async (_label, query) => {
    await expect(transform(query)).rejects.toHaveProperty('status', 422);
  });

  it('names every valid sort value in the refusal so the API copy is complete', async () => {
    const validSorts = [
      'joined_new',
      'joined_old',
      'name_az',
      'name_za',
      'code_az',
      'code_za',
    ];
    let thrown: unknown;
    try {
      await transform({ sort: 'random' });
    } catch (err) {
      thrown = err;
    }
    const response = (
      thrown as { getResponse?: () => unknown }
    ).getResponse?.();
    const text = JSON.stringify(response);
    expect(text).toContain(
      'sort must be joined_new, joined_old, name_az, name_za, code_az or code_za',
    );
    for (const sort of validSorts) expect(text).toContain(sort);
  });

  it.each([
    'joined_new',
    'joined_old',
    'name_az',
    'name_za',
    'code_az',
    'code_za',
  ])('accepts sort %s', async (sort) => {
    await expect(transform({ sort })).resolves.toMatchObject({ sort });
  });

  it('strips unknown keys instead of letting them reach the service', async () => {
    const dto = await transform({ status: 'active', tenantId: 'other' });

    expect(dto).not.toHaveProperty('tenantId');
    expect(dto).toMatchObject({ status: 'active' });
  });
});
