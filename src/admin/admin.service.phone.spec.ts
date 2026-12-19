import { parsePhone, splitDialCode } from './admin.service';

describe('phone parsing helpers', () => {
  it('splits a generic +<code> number against the known dial codes', () => {
    expect(splitDialCode('919876543210', ['+91', '+1'])).toEqual({
      countryCode: '+91',
      phoneNumber: '9876543210',
    });
    expect(splitDialCode('12125550100', ['+91', '+1'])).toEqual({
      countryCode: '+1',
      phoneNumber: '2125550100',
    });
  });

  it('prefers the longest dial code and falls back when the remainder is too short', () => {
    expect(splitDialCode('919876543210', ['+91', '+919'])).toEqual({
      countryCode: '+919',
      phoneNumber: '876543210',
    });
    expect(splitDialCode('911234', ['+91', '+911'])).toEqual({
      countryCode: '+91',
      phoneNumber: '1234',
    });
  });

  it('accepts dial codes without a plus and rejects empty or non-numeric matches', () => {
    expect(splitDialCode('442071838750', ['44'])).toEqual({
      countryCode: '+44',
      phoneNumber: '2071838750',
    });
    expect(splitDialCode('123', ['+', '+1'])).toBeNull();
    expect(splitDialCode('919876543210', [])).toBeNull();
  });

  it('parses formatted generic numbers, bare 10-digit and 91-prefixed numbers', () => {
    const codes = ['+91', '+1'];
    expect(parsePhone('+91 98765-43210', codes)).toEqual({
      countryCode: '+91',
      phoneNumber: '9876543210',
    });
    expect(parsePhone('+1 (212) 555.0100', codes)).toEqual({
      countryCode: '+1',
      phoneNumber: '2125550100',
    });
    expect(parsePhone('98765 43210', codes)).toEqual({
      countryCode: '+91',
      phoneNumber: '9876543210',
    });
    expect(parsePhone('91 98765 43210', codes)).toEqual({
      countryCode: '+91',
      phoneNumber: '9876543210',
    });
  });

  it('returns null for short, alphabetic and unknown-country numbers', () => {
    expect(parsePhone('987654321', ['+91'])).toBeNull();
    expect(parsePhone('not-a-number', ['+91'])).toBeNull();
    expect(parsePhone('+44 2071838750', ['+91'])).toBeNull();
    expect(parsePhone('', ['+91'])).toBeNull();
  });
});
