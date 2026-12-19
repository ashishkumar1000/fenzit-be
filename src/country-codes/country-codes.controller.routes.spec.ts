import { CountryCodesController } from './country-codes.controller';
import type { CountryCodesService } from './country-codes.service';

describe('CountryCodesController routes', () => {
  it('returns the reference list from the service', async () => {
    const rows = [
      { dialCode: '+91', countryName: 'India', iso2: 'IN' },
      { dialCode: '+1', countryName: 'United States', iso2: 'US' },
    ];
    const service = { list: jest.fn().mockResolvedValue(rows) };
    const controller = new CountryCodesController(
      service as unknown as CountryCodesService,
    );

    await expect(controller.list()).resolves.toBe(rows);
    expect(service.list).toHaveBeenCalledTimes(1);
  });
});
