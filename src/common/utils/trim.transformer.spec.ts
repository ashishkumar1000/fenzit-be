import type { TransformFnParams } from 'class-transformer';
import {
  trim,
  trimArray,
  trimToNull,
  trimToUndefined,
} from './trim.transformer';

const params = (value: unknown) => ({ value }) as TransformFnParams;

describe('trim', () => {
  it('trims strings (empty becomes an empty string)', () => {
    expect(trim(params('  Ravi  '))).toBe('Ravi');
    expect(trim(params('   '))).toBe('');
  });

  it('passes non-string values through untouched', () => {
    expect(trim(params(42))).toBe(42);
    expect(trim(params(null))).toBeNull();
    expect(trim(params(undefined))).toBeUndefined();
    const obj = { a: 1 };
    expect(trim(params(obj))).toBe(obj);
  });
});

describe('trimToUndefined', () => {
  it('trims strings and maps blank-only strings to undefined', () => {
    expect(trimToUndefined(params('  cursor-token  '))).toBe('cursor-token');
    expect(trimToUndefined(params(''))).toBeUndefined();
    expect(trimToUndefined(params('   '))).toBeUndefined();
  });

  it('passes non-string values through untouched', () => {
    expect(trimToUndefined(params(0))).toBe(0);
    expect(trimToUndefined(params(null))).toBeNull();
    expect(trimToUndefined(params(undefined))).toBeUndefined();
    const obj = { a: 1 };
    expect(trimToUndefined(params(obj))).toBe(obj);
  });
});

describe('trimToNull', () => {
  it('trims strings and maps empty/whitespace-only strings to null', () => {
    expect(trimToNull(params('  Gandhi Jayanti  '))).toBe('Gandhi Jayanti');
    expect(trimToNull(params(''))).toBeNull();
    expect(trimToNull(params('   \t '))).toBeNull();
  });

  it('passes non-strings through untouched', () => {
    expect(trimToNull(params(null))).toBeNull();
    expect(trimToNull(params(undefined))).toBeUndefined();
    const obj = { a: 1 };
    expect(trimToNull(params(obj))).toBe(obj);
  });
});

describe('trimArray', () => {
  it('trims only string elements and preserves other elements', () => {
    expect(trimArray(params(['  id-1 ', 5, null, ' id-2  ']))).toEqual([
      'id-1',
      5,
      null,
      'id-2',
    ]);
    expect(trimArray(params([]))).toEqual([]);
  });

  it('passes non-array values through untouched', () => {
    expect(trimArray(params('  id-1 '))).toBe('  id-1 ');
    expect(trimArray(params(null))).toBeNull();
  });
});
