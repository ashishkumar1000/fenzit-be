import {
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import {
  readEmployeeNames,
  readOverrides,
  readWeeklyOffConfigured,
} from './weekly-offs.repository';

function thenableChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ['select', 'eq', 'order', 'neq', 'in']) {
    chain[m] = jest.fn(() => chain);
  }
  (chain as unknown as { then: unknown }).then = jest.fn(
    (resolve: (v: unknown) => unknown) => resolve(result),
  );
  return chain;
}

describe('weekly-offs repository failure paths', () => {
  const tenantId = '00000000-0000-4000-8000-0000000000c5';

  it('maps the configured-flag query error to a 500', async () => {
    const chain = thenableChain({
      data: null,
      error: { message: 'db down' },
    });
    chain['maybeSingle'] = jest.fn().mockResolvedValue({
      data: null,
      error: { message: 'db down' },
    });
    const admin = { from: jest.fn(() => chain) };

    const error = await readWeeklyOffConfigured(admin as never, tenantId).catch(
      (e: InternalServerErrorException) => e,
    );

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        error_code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to read weekly-off configured flag',
      },
    );
  });

  it('throws the tenant-not-found 404 when the tenant row is missing', async () => {
    const chain = thenableChain({ data: null, error: null });
    chain['maybeSingle'] = jest
      .fn()
      .mockResolvedValue({ data: null, error: null });
    const admin = { from: jest.fn(() => chain) };

    const error = await readWeeklyOffConfigured(admin as never, tenantId).catch(
      (e: NotFoundException) => e,
    );

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getStatus()).toBe(404);
    expect((error as NotFoundException).getResponse()).toMatchObject({
      error_code: 'ATTENDANCE_TENANT_NOT_FOUND',
    });
  });

  it('maps an overrides query error to a 500', async () => {
    const chain = thenableChain({
      data: null,
      error: { message: 'db down' },
    });
    const admin = { from: jest.fn(() => chain) };

    const error = await readOverrides(
      admin as never,
      tenantId,
      'employee-1',
    ).catch((e: InternalServerErrorException) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        message: 'Failed to read weekly-off overrides',
      },
    );
    expect(chain.eq).toHaveBeenCalledWith('employee_id', 'employee-1');
  });

  it('returns an empty map without querying when no employee ids are given', async () => {
    const from = jest.fn();
    const result = await readEmployeeNames({ from } as never, tenantId, []);

    expect(result.size).toBe(0);
    expect(from).not.toHaveBeenCalled();
  });

  it('names the members read (not the overrides table) when employee names fail', async () => {
    const chain = thenableChain({
      data: null,
      error: { message: 'db down' },
    });
    const from = jest.fn(() => chain);

    const error = await readEmployeeNames({ from } as never, tenantId, [
      'employee-1',
    ]).catch((e: InternalServerErrorException) => e);

    expect(from).toHaveBeenCalledWith('memberships');
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        error_code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to read employee names',
      },
    );
  });
});
