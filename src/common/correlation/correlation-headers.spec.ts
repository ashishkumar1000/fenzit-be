import {
  CORRELATION_HEADER,
  parseCorrelationHeader,
} from './correlation-headers';

const UUID = '11111111-2222-4333-8444-555555555555';

describe('parseCorrelationHeader', () => {
  it('accepts any version UUID in either case', () => {
    expect(CORRELATION_HEADER).toBe('x-correlation-id');
    expect(parseCorrelationHeader(UUID)).toBe(UUID);
    expect(parseCorrelationHeader('9ABCDEF0-1234-4567-8ABC-DEF012345678')).toBe(
      '9ABCDEF0-1234-4567-8ABC-DEF012345678',
    );
    expect(parseCorrelationHeader('0192f9b0-1111-7111-8111-111111111111')).toBe(
      '0192f9b0-1111-7111-8111-111111111111',
    );
  });

  it('rejects non-string, missing, blank and array-valued headers', () => {
    expect(parseCorrelationHeader(undefined)).toBeNull();
    expect(parseCorrelationHeader(null)).toBeNull();
    expect(parseCorrelationHeader(123)).toBeNull();
    expect(parseCorrelationHeader([UUID])).toBeNull();
    expect(parseCorrelationHeader('')).toBeNull();
    expect(parseCorrelationHeader('   ')).toBeNull();
  });

  it('rejects over-length values before matching, and non-UUID payloads', () => {
    expect(parseCorrelationHeader(`${UUID}${'a'.repeat(30)}`)).toBeNull();
    expect(parseCorrelationHeader('a'.repeat(65))).toBeNull();
    expect(parseCorrelationHeader(`${UUID}\r\ninjected`)).toBeNull();
    expect(parseCorrelationHeader(`{${UUID}}`)).toBeNull();
    expect(parseCorrelationHeader(` ${UUID}`)).toBeNull();
  });
});
