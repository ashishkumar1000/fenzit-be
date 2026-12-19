import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { TenantValidityDto } from './tenant-validity.dto';

async function errorsOf(plain: object) {
  return (await validate(plainToInstance(TenantValidityDto, plain))).map(
    (e) => e.property,
  );
}

describe('TenantValidityDto validation', () => {
  it.each([
    { validUntil: '2027-03-01T00:00:00.000Z' },
    { validUntil: '2027-03-01T00:00:00+05:30' },
    { validUntil: '2027-03-01T00:00:00.000-04:00' },
  ])('accepts ISO instant %j', async (plain) => {
    expect(await errorsOf(plain)).toEqual([]);
  });

  it.each([
    {},
    { validUntil: null },
    { validUntil: '' },
    { validUntil: 123 },
    { validUntil: '2027-03-01T00:00:00' },
    { validUntil: '2027-03-01' },
    { validUntil: 'not-a-dateZ' },
  ])('rejects invalid value %j', async (plain) => {
    expect(await errorsOf(plain)).toContain('validUntil');
  });
});
