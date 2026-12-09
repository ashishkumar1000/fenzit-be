import * as XLSX from 'xlsx';
import {
  buildMcRows,
  ipName,
  mcToXls,
  MC_HEADERS,
  wagesText,
  wholeDays,
  type McSlip,
} from './esi-mc-export';

const slip = (over: Partial<McSlip> = {}): McSlip => ({
  membershipId: 'aaaaaaaa-0000-0000-0000-000000000000',
  employeeName: 'Asha Rao',
  ipNumber: '5500000001',
  paidDays: 30,
  esiWages: 20000,
  excluded: false,
  ...over,
});

describe('ESIC MC rows', () => {
  it('lists a paid, insured person with code 0 and a blank last working day', () => {
    const { rows, warnings } = buildMcRows([slip()]);
    expect(rows).toEqual([['5500000001', 'Asha Rao', '30', '20000', '0', '']]);
    expect(warnings).toEqual([]);
  });

  it('rounds fractional paid days UP to a whole number', () => {
    expect(wholeDays(14.5)).toBe(15);
    expect(wholeDays(0.01)).toBe(1);
    expect(wholeDays(30)).toBe(30);
    expect(wholeDays(14.0000000001)).toBe(14); // float noise is not a day
    expect(wholeDays(0)).toBe(0);
  });

  it('writes wages as plain text with no thousands separator', () => {
    expect(wagesText(20000)).toBe('20000');
    expect(wagesText(20000.5)).toBe('20000.50');
    expect(wagesText(10456.07)).toBe('10456.07');
    expect(wagesText(0.1 + 0.2)).toBe('0.30');
  });

  it('keeps only letters and spaces in the IP name', () => {
    expect(ipName('  Asha  K. Rao-Singh (Jr) ')).toBe('Asha K Rao Singh Jr');
    expect(ipName('José Müller')).toBe('Jose Muller');
    expect(ipName('राम 123')).toBe('');
    expect(ipName(null)).toBe('');
  });

  it('leaves out uninsured, excluded and zero-wage people without noise', () => {
    const { rows, warnings } = buildMcRows([
      slip({ esiWages: 0 }), // over the ceiling / not covered, but paid days
      slip({ excluded: true }),
      slip({ excluded: true, esiWages: 0, paidDays: 0 }),
    ]);
    expect(rows).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('names a person whose ESI number is not 10 digits and leaves them out', () => {
    const { rows, warnings } = buildMcRows([
      slip({ ipNumber: '12345' }),
      slip({ ipNumber: '55000000012' }),
      slip({ ipNumber: ' 5500000002 ', employeeName: 'Ok Person' }),
      slip({ ipNumber: null, employeeName: 'No Number' }),
    ]);
    expect(rows.map((r) => r[0])).toEqual(['5500000002']); // trimmed, valid
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('not 10 digits');
    // a person with no number and ESI wages is also named
    expect(warnings[0]).toContain('No Number');
  });

  it('warns by name about someone on the roll with zero paid days', () => {
    const { rows, warnings } = buildMcRows([
      slip({ esiWages: 0, paidDays: 0, employeeName: 'On Leave Lata' }),
      slip({
        esiWages: 0,
        paidDays: 0,
        ipNumber: null,
        employeeName: 'Nobody',
      }),
    ]);
    expect(rows).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('On Leave Lata');
    expect(warnings[0]).not.toContain('Nobody'); // no IP number: not insured
  });

  it('never lists an excluded person, even with a bad number', () => {
    const { rows, warnings } = buildMcRows([
      slip({ excluded: true, ipNumber: '12' }),
      slip({ excluded: true, esiWages: 0, paidDays: 0 }),
    ]);
    expect(rows).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('caps the names in a warning and counts the rest', () => {
    const many = Array.from({ length: 500 }, (_, i) =>
      slip({ ipNumber: '1', employeeName: `Person Number${i}` }),
    );
    const { warnings } = buildMcRows(many);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('and 490 more');
    expect(encodeURIComponent(JSON.stringify(warnings)).length).toBeLessThan(
      1500,
    );
  });

  it('hints at a split only above 500 people', () => {
    const at = (n: number) =>
      buildMcRows(Array.from({ length: n }, () => slip())).warnings;
    expect(at(500)).toEqual([]);
    expect(at(501)[0]).toContain('501 people');
  });

  it('rounds days at the x.00 / x.01 boundary', () => {
    expect(wholeDays(14.0)).toBe(14);
    expect(wholeDays(14.01)).toBe(15);
    expect(wholeDays(14.99)).toBe(15);
  });

  it('flags a blank IP name but still lists the person', () => {
    const { rows, warnings } = buildMcRows([slip({ employeeName: '123' })]);
    expect(rows).toHaveLength(1);
    expect(warnings[0]).toContain('5500000001');
  });

  it('keeps the payslip order', () => {
    const { rows } = buildMcRows([
      slip({ ipNumber: '5500000009' }),
      slip({ ipNumber: '5500000003' }),
    ]);
    expect(rows.map((r) => r[0])).toEqual(['5500000009', '5500000003']);
  });
});

describe('ESIC MC .xls file', () => {
  const read = (rows: string[][]) =>
    XLSX.read(mcToXls(rows), { type: 'buffer', raw: true });

  it('is a real Excel 97-2003 binary, not a zip', () => {
    const buf = mcToXls([['5500000001', 'Asha Rao', '30', '20000', '0', '']]);
    expect([...buf.subarray(0, 4)]).toEqual([0xd0, 0xcf, 0x11, 0xe0]); // OLE2
  });

  it('carries the six headers and every cell as Text', () => {
    const wb = read([['5500000001', 'Asha Rao', '30', '20000.50', '0', '']]);
    const ws = wb.Sheets[wb.SheetNames[0]];
    const grid = XLSX.utils.sheet_to_json<string[]>(ws, {
      header: 1,
      raw: true,
      blankrows: false,
    });
    expect(grid[0]).toEqual([...MC_HEADERS]);
    expect(grid[1].slice(0, 5)).toEqual([
      '5500000001',
      'Asha Rao',
      '30',
      '20000.50',
      '0',
    ]);
    for (const [addr, cell] of Object.entries(ws)) {
      if (addr.startsWith('!')) continue;
      expect((cell as XLSX.CellObject).t).toBe('s');
    }
  });

  it('marks every cell with the Text number format and keeps column six', () => {
    const wb = XLSX.read(
      mcToXls([['5500000001', 'Asha Rao', '30', '20000', '0', '']]),
      { type: 'buffer', raw: true, cellNF: true },
    );
    const ws = wb.Sheets[wb.SheetNames[0]];
    for (const addr of ['A1', 'F1', 'A2', 'B2', 'C2', 'D2', 'E2']) {
      expect(ws[addr].z).toBe('@');
    }
    expect(XLSX.utils.decode_range(ws['!ref']!).e.c).toBe(5);
  });

  it('keeps a leading-zero IP number intact', () => {
    const wb = read([['0123456789', 'A B', '1', '100', '0', '']]);
    const ws = wb.Sheets[wb.SheetNames[0]];
    expect(ws['A2'].v).toBe('0123456789');
  });
});
