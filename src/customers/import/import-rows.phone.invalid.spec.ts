import { parsePhone } from './import-rows.phone';

describe('parsePhone — country-code prefix guard', () => {
  const opts = { dialCodes: ['+91', '+1'], defaultCountryCode: '+91' };

  it('refuses a longer number that starts with the default dial code (avoid doubling)', () => {
    const result = parsePhone('919876543210', opts);
    expect(result.value).toBeNull();
    expect(result.reason?.code).toBe('PHONE_INVALID');
  });

  it('accepts the national number and a number with a different explicit default', () => {
    expect(parsePhone('9876543210', opts).value).toEqual({
      countryCode: '+91',
      phoneNumber: '9876543210',
      ownCode: false,
    });
    expect(
      parsePhone('919876543210', {
        dialCodes: ['+91', '+1'],
        defaultCountryCode: '+1',
      }).value,
    ).toEqual({
      countryCode: '+1',
      phoneNumber: '919876543210',
      ownCode: false,
    });
  });
});
