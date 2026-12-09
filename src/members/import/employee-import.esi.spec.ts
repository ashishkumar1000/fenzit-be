import { checkRowFields } from './employee-import.row-rules';
import type { ParsedRow } from './employee-import.parse';
import type { ImportSnapshot } from './employee-import.snapshot';

/**
 * The "ESI number" import column: optional, exactly 10 digits, and a
 * spreadsheet-mangled number (exponent form, a stray letter) is an error
 * the owner can fix — never silently stored.
 */
const snapshot = (): ImportSnapshot => ({
  offices: [{ id: 'off-1', name: 'HQ' }],
  skills: [],
  employeeCodes: new Map(),
  phones: new Map(),
  membersById: new Map(),
  memberIdByPhone: new Map(),
  memberIdByCode: new Map(),
});

const run = (esi: string | undefined, numeric = false) => {
  const row: ParsedRow = {
    rowNumber: 2,
    numericColumns: numeric ? ['esiNumber'] : [],
    values: {
      fullName: 'Asha Rao',
      mobile: '9111111111',
      dateOfJoining: '01/04/2025',
      ...(esi === undefined ? {} : { esiNumber: esi }),
    },
  };
  const { clean, issues } = checkRowFields(row, snapshot(), '2026-12-05');
  return {
    clean,
    esiIssues: issues.filter((i) => i.column.toLowerCase().includes('esi')),
  };
};

describe('import column: ESI number', () => {
  it('a blank cell is fine and stores null', () => {
    for (const blank of [undefined, '', '   ']) {
      const r = run(blank);
      expect(r.esiIssues).toEqual([]);
      expect(r.clean.esiNumber).toBeNull();
    }
  });

  it('exactly 10 digits is accepted and kept', () => {
    const r = run('1234567890');
    expect(r.esiIssues).toEqual([]);
    expect(r.clean.esiNumber).toBe('1234567890');
  });

  it.each([
    '123456789',
    '12345678901',
    '12345ABCDE',
    '1234-56789',
    '1.23457E+9',
  ])('rejects %j with a plain-English error', (bad) => {
    const r = run(bad);
    expect(r.esiIssues).toHaveLength(1);
    expect(r.esiIssues[0].level).toBe('error');
    expect(r.esiIssues[0].message.length).toBeGreaterThan(0);
  });
});
