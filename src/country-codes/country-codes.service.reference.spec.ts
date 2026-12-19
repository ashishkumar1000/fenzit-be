import { InternalServerErrorException, Logger } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { CountryCodesService } from './country-codes.service';

function make(result: { data?: unknown; error?: unknown }) {
  const order = jest.fn().mockResolvedValue({
    data: result.data ?? null,
    error: result.error ?? null,
  });
  const select = jest.fn().mockReturnValue({ order });
  const from = jest.fn().mockReturnValue({ select });
  const factory = {
    createPublic: jest.fn(() => ({ from })),
    createAdmin: jest.fn(),
  };
  const service = new CountryCodesService(
    factory as unknown as SupabaseClientFactory,
  );
  return { service, factory, from, select, order };
}

describe('CountryCodesService.list', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reads the public table with the anon client, sorted by country name, and maps the rows', async () => {
    const { service, factory, from, select, order } = make({
      data: [
        { dial_code: '+91', country_name: 'India', iso2: 'IN' },
        { dial_code: '+1', country_name: 'United States', iso2: 'US' },
      ],
    });

    await expect(service.list()).resolves.toEqual([
      { dialCode: '+91', countryName: 'India', iso2: 'IN' },
      { dialCode: '+1', countryName: 'United States', iso2: 'US' },
    ]);
    expect(factory.createPublic).toHaveBeenCalledTimes(1);
    expect(factory.createAdmin).not.toHaveBeenCalled();
    expect(from).toHaveBeenCalledWith('country_codes');
    expect(select).toHaveBeenCalledWith('dial_code, country_name, iso2');
    expect(order).toHaveBeenCalledWith('country_name', { ascending: true });
  });

  it('returns an empty list when there are no rows', async () => {
    const { service } = make({ data: null });

    await expect(service.list()).resolves.toEqual([]);
  });

  it('maps a database failure to a 500 and logs only the error code', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service } = make({
      data: null,
      error: { code: '08006', message: 'connection failure' },
    });

    const error = await service.list().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to load country codes',
    });
    expect(logger).toHaveBeenCalledWith(
      'Failed to list country codes (code=08006)',
    );
  });

  it('logs "none" when the database error has no code', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service } = make({ data: null, error: {} });

    await expect(service.list()).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    expect(logger).toHaveBeenCalledWith(
      'Failed to list country codes (code=none)',
    );
  });
});
