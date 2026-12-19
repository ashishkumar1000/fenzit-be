import { Logger } from '@nestjs/common';
import { writeImportRow } from './import-commit.writes';
import type { ImportRowResult } from './import-rows.types';

const ROW: ImportRowResult = {
  rowIndex: 2,
  status: 'valid',
  normalised: {
    name: 'Asha',
    address: '12 MG Road',
    countryCode: '+91',
    phoneNumber: '9876543210',
    latitude: null,
    longitude: null,
    city: null,
    state: null,
    pincode: null,
    addressDetails: null,
  },
  reasons: [],
  flags: [],
  existingCustomerId: 'cust-1',
};

describe('writeImportRow — existing customer update failure', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('fails the row (never throws) when the stored address cannot be read', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const maybeSingle = jest
      .fn()
      .mockResolvedValue({ data: null, error: { message: 'read failed' } });
    const eq2 = jest.fn().mockReturnValue({ maybeSingle });
    const eq1 = jest.fn().mockReturnValue({ eq: eq2 });
    const select = jest.fn().mockReturnValue({ eq: eq1 });
    const admin = {
      from: jest.fn((table: string) => {
        if (table !== 'customers') throw new Error(`unexpected table ${table}`);
        return { select };
      }),
    };

    const result = await writeImportRow(admin as never, 'tenant-uuid', ROW);

    expect(result).toMatchObject({
      rowIndex: 2,
      status: 'failed',
      customerId: null,
      reasons: [expect.objectContaining({ code: 'ROW_SAVE_FAILED' })],
    });
    expect(warn).toHaveBeenCalled();
  });
});
