import { escapeFormula, unescapeFormula } from './formula-escape';

describe('escapeFormula', () => {
  it.each([
    '=SUM(A1:A2)',
    '+1',
    '-1',
    '@handle',
    '\tlead',
    '\rlead',
    '\nlead',
    "'=x",
  ])('prefixes one apostrophe to %j', (value) => {
    expect(escapeFormula(value)).toBe(`'${value}`);
  });

  it('leaves ordinary text and mid-string formula chars unchanged', () => {
    expect(escapeFormula('Ravi')).toBe('Ravi');
    expect(escapeFormula('a=b')).toBe('a=b');
    expect(escapeFormula('')).toBe('');
  });
});

describe('unescapeFormula', () => {
  it('strips exactly the one apostrophe escapeFormula added', () => {
    for (const value of ['=SUM(A1)', '+1', '-1', '@x', '\t', "''=x"]) {
      expect(unescapeFormula(escapeFormula(value))).toBe(value);
      expect(unescapeFormula(`'${value}`)).toBe(value);
    }
  });

  it('keeps a lone user apostrophe and plain text untouched, stripping one escape layer', () => {
    expect(unescapeFormula("'hello")).toBe("'hello");
    expect(unescapeFormula("''hello")).toBe("'hello");
    expect(unescapeFormula('hello')).toBe('hello');
  });
});
