import { dtoToParsedRows, phonesOf } from './employee-import.rows';
import type { ImportRowDto } from './dto/validate-import.dto';
import type { ParsedRow } from './employee-import.parse';

/**
 * The browser echoes the parse's `numericColumns` on every later call. These
 * tests pin that round trip: without it, a re-check, the error-rows file and
 * the commit would lose the "typed as a number" verdict the first review saw.
 */
describe('dtoToParsedRows', () => {
  it('keeps a known numeric-column key', () => {
    const rows = [
      {
        rowNumber: 2,
        fullName: 'Asha Rao',
        mobile: '9000000001',
        bankAccount: '001234567890',
        numericColumns: ['bankAccount'],
      },
    ] as ImportRowDto[];

    const [parsed] = dtoToParsedRows(rows);

    expect(parsed.numericColumns).toEqual(['bankAccount']);
    expect(parsed.values.bankAccount).toBe('001234567890');
  });

  it('drops a key that is not in the catalogue, so a crafted body cannot reach the rules', () => {
    const rows = [
      {
        rowNumber: 2,
        mobile: '9000000001',
        numericColumns: ['bankAccount', 'notAColumn'],
      },
    ] as ImportRowDto[];

    expect(dtoToParsedRows(rows)[0].numericColumns).toEqual(['bankAccount']);
  });

  it('treats a row with no verdict as text cells', () => {
    const rows = [{ rowNumber: 3, mobile: '9000000002' }] as ImportRowDto[];

    expect(dtoToParsedRows(rows)[0].numericColumns).toEqual([]);
  });

  it('ignores non-string cell values and unknown keys', () => {
    const rows = [
      {
        rowNumber: 2,
        fullName: 'Asha',
        mobile: 42,
        extra: 'ignored',
      },
    ] as unknown as ImportRowDto[];

    const [parsed] = dtoToParsedRows(rows);

    expect(parsed.values.fullName).toBe('Asha');
    expect(parsed.values.mobile).toBeUndefined();
    expect(parsed.values).not.toHaveProperty('extra');
  });
});

describe('phonesOf', () => {
  const row = (mobile: string | undefined): ParsedRow => ({
    rowNumber: 2,
    values: { mobile },
    numericColumns: [],
  });

  it('returns the unique cleaned 10-digit mobile numbers in the file', () => {
    expect(
      phonesOf([
        row('+91 98765 43210'),
        row('98765-43210'),
        row('09111111111'),
        row('9222222222'),
      ]),
    ).toEqual(['9876543210', '9111111111', '9222222222']);
  });

  it('drops missing and invalid numbers', () => {
    expect(
      phonesOf([row(undefined), row(''), row('12345'), row('5876543210')]),
    ).toEqual([]);
  });
});
