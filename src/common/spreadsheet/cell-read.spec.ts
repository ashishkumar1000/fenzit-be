import type ExcelJS from 'exceljs';
import { cellText, dateCellToIso, readDateCell } from './cell-read';

const cell = (value: unknown) => value as ExcelJS.CellValue;

describe('cellText', () => {
  it('returns null for empty values and blank strings', () => {
    expect(cellText(null)).toBeNull();
    expect(cellText(undefined)).toBeNull();
    expect(cellText('')).toBeNull();
    expect(cellText('   ')).toBeNull();
  });

  it('trims text and stringifies numbers (including zero)', () => {
    expect(cellText('  Ravi  ')).toBe('Ravi');
    expect(cellText(0)).toBe('0');
    expect(cellText(42.5)).toBe('42.5');
  });

  it('converts Date cells to YYYY-MM-DD', () => {
    expect(cellText(new Date('2026-09-30T00:00:00Z'))).toBe('2026-09-30');
  });

  it('joins richText runs and returns null when all parts are blank', () => {
    expect(
      cellText(
        cell({
          richText: [{ text: 'Asha' }, {}, { text: ' Traders ' }],
        }),
      ),
    ).toBe('Asha Traders');
    expect(cellText(cell({ richText: [{ text: '   ' }, {}] }))).toBeNull();
  });

  it('reads hyperlink text, trimming or nulling blank text', () => {
    expect(
      cellText(cell({ text: ' https://fenzit.com ', hyperlink: 'x' })),
    ).toBe('https://fenzit.com');
    expect(cellText(cell({ text: '   ' }))).toBeNull();
    expect(cellText(cell({ text: null }))).toBeNull();
  });

  it('reads the cached result of formula cells recursively', () => {
    expect(cellText(cell({ formula: 'A1+1', result: 41 }))).toBe('41');
    expect(cellText(cell({ formula: 'B1', result: ' 2026-09-30 ' }))).toBe(
      '2026-09-30',
    );
    expect(cellText(cell({ formula: 'A1', result: null }))).toBeNull();
    expect(
      cellText(
        cell({ formula: 'A1', result: new Date('2026-09-30T00:00:00Z') }),
      ),
    ).toBe('2026-09-30');
  });

  it('returns null for unsupported object shapes', () => {
    expect(cellText(cell({ foo: 'bar' }))).toBeNull();
    expect(cellText(cell([]))).toBeNull();
  });
});

describe('dateCellToIso', () => {
  it('uses UTC parts for UTC midnight dates and local parts otherwise', () => {
    expect(dateCellToIso(new Date('2026-09-30T00:00:00Z'))).toBe('2026-09-30');
    const localNoon = new Date(2026, 8, 30, 12, 30, 0);
    expect(dateCellToIso(localNoon)).toBe('2026-09-30');
  });
});

describe('readDateCell', () => {
  it('returns null for blank or non-date text', () => {
    expect(readDateCell(null)).toBeNull();
    expect(readDateCell('')).toBeNull();
    expect(readDateCell('yesterday')).toBeNull();
    expect(readDateCell('2026/09/30')).toBeNull();
  });

  it('reads Date values and ISO dates including single-digit parts', () => {
    expect(readDateCell(new Date('2026-09-30T00:00:00Z'))).toBe('2026-09-30');
    expect(readDateCell('2026-09-30')).toBe('2026-09-30');
    expect(readDateCell('2026-9-3')).toBe('2026-09-03');
  });

  it('rejects impossible calendar dates instead of rolling them over', () => {
    expect(readDateCell('2026-02-30')).toBeNull();
    expect(readDateCell('2026-13-01')).toBeNull();
    expect(readDateCell('31/02/2026')).toBeNull();
    expect(readDateCell('30/13/2026')).toBeNull();
    expect(readDateCell('29/02/2025')).toBeNull();
    expect(readDateCell('29/02/2024')).toBe('2024-02-29');
  });

  it('reads day-first D/M/YYYY and D-M-YY dates', () => {
    expect(readDateCell('30/09/2026')).toBe('2026-09-30');
    expect(readDateCell('3-9-2026')).toBe('2026-09-03');
    expect(readDateCell('30/9/26')).toBe('2026-09-30');
  });

  it('reads an Excel serial, flooring fractional time, within 1950–2099', () => {
    expect(readDateCell('46295')).toBe('2026-09-30');
    expect(readDateCell('46295.75')).toBe('2026-09-30');
    expect(readDateCell('18264')).not.toBeNull();
    expect(readDateCell('73050')).not.toBeNull();
    expect(readDateCell('18263')).toBeNull();
    expect(readDateCell('73051')).toBeNull();
    expect(readDateCell('123')).toBeNull();
  });
});
