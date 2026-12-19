import ExcelJS from 'exceljs';
import {
  SHEET_EMPLOYEES,
  SHEET_LISTS,
  TEMPLATE_VERSION_TEXT,
} from './employee-import.columns';
import { parseEmployeeFile } from './employee-import.parse';

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

async function workbook(
  sheets: { name: string; rows: ExcelJS.CellValue[][] }[],
  options: { version?: string | null } = {},
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  if (options.version !== null) {
    const lists = wb.addWorksheet(SHEET_LISTS);
    if (options.version !== undefined)
      lists.getCell('Z1').value = options.version;
  }
  for (const def of sheets) {
    const sheet = wb.addWorksheet(def.name);
    for (const row of def.rows) sheet.addRow(row);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const V2 = { version: TEMPLATE_VERSION_TEXT };

describe('parseEmployeeFile — Template v2 header aliases', () => {
  it('accepts every old header alias and maps it to the catalogue key', async () => {
    const headers = [
      'Full name *',
      'Mobile number *',
      'Role',
      'Reports to',
      'Skills',
      'Employee code',
      'Designation',
      'Date of joining (DD/MM/YYYY)',
      'Office',
      'Date of birth (DD/MM/YYYY)',
      'PAN',
      'UAN',
      'ESI',
      'PF account number',
      'Bank account number',
      'IFSC',
      'Bank name',
    ];
    const values = [
      'Asha Rao',
      '9111111111',
      'Admin',
      '9000000001',
      'AC Service, Electrician',
      'EMP-1',
      'Tech',
      '05/01/2026',
      'HQ',
      '20/03/1995',
      'ABCDE1234F',
      '100123456789',
      '1234567890',
      'GJ/AHM/1',
      '001234567890',
      'HDFC0001234',
      'HDFC Bank',
    ];
    const parsed = await parseEmployeeFile(
      await workbook([{ name: SHEET_EMPLOYEES, rows: [headers, values] }], V2),
      XLSX_MIME,
    );
    expect(parsed.ignoredColumns).toEqual([]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0].values).toMatchObject({
      fullName: 'Asha Rao',
      mobile: '9111111111',
      role: 'Admin',
      reportsTo: '9000000001',
      skills: 'AC Service, Electrician',
      employeeCode: 'EMP-1',
      designation: 'Tech',
      dateOfJoining: '05/01/2026',
      office: 'HQ',
      dateOfBirth: '20/03/1995',
      pan: 'ABCDE1234F',
      uan: '100123456789',
      esiNumber: '1234567890',
      pfAccount: 'GJ/AHM/1',
      bankAccount: '001234567890',
      ifsc: 'HDFC0001234',
      bankName: 'HDFC Bank',
    });
  });

  it.each(['ESIC number', 'ESI IP number'])(
    'accepts the %s alias for the ESI column',
    async (alias) => {
      const parsed = await parseEmployeeFile(
        await workbook(
          [
            {
              name: SHEET_EMPLOYEES,
              rows: [
                ['Full name *', 'Mobile number *', alias],
                ['Asha Rao', '9111111111', '1234567890'],
              ],
            },
          ],
          V2,
        ),
        XLSX_MIME,
      );
      expect(parsed.rows[0].values.esiNumber).toBe('1234567890');
    },
  );

  it('matches headers ignoring case, extra spaces, the required star and a UTF-8 BOM', async () => {
    const parsed = await parseEmployeeFile(
      await workbook(
        [
          {
            name: SHEET_EMPLOYEES,
            rows: [
              [
                '\uFEFFfull   NAME *',
                'MOBILE number',
                ' access   TYPE ',
                'employee   CODE',
                'reports TO',
              ],
              ['Asha Rao', '9111111111', 'Viewer', 'EMP-1', 'EMP-2'],
            ],
          },
        ],
        V2,
      ),
      XLSX_MIME,
    );
    expect(parsed.ignoredColumns).toEqual([]);
    expect(parsed.rows[0].values).toMatchObject({
      fullName: 'Asha Rao',
      mobile: '9111111111',
      role: 'Viewer',
      employeeCode: 'EMP-1',
      reportsTo: 'EMP-2',
    });
  });
});

describe('parseEmployeeFile — old .xlsx template rejection', () => {
  const validSheet = {
    name: SHEET_EMPLOYEES,
    rows: [
      ['Full name *', 'Mobile number *'],
      ['Asha Rao', '9111111111'],
    ],
  };

  it.each([
    ['a v1 version cell', { version: 'fenzit-employee-template:v1' }],
    ['a missing version cell', { version: undefined }],
    ['no Lists sheet', { version: null }],
  ])('rejects %s with OLD_TEMPLATE', async (_label, options) => {
    await expect(
      parseEmployeeFile(await workbook([validSheet], options), XLSX_MIME),
    ).rejects.toMatchObject({
      code: 'OLD_TEMPLATE',
      message:
        'You are using an old Excel template. Please download the latest one.',
    });
  });

  it('checks the template version before the headers, so an old file asks for the new template first', async () => {
    await expect(
      parseEmployeeFile(
        await workbook(
          [{ name: SHEET_EMPLOYEES, rows: [['Something else']] }],
          { version: undefined },
        ),
        XLSX_MIME,
      ),
    ).rejects.toMatchObject({ code: 'OLD_TEMPLATE' });
  });

  it('rejects a file whose Lists sheet exists but has no version cell', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet(SHEET_LISTS);
    const sheet = wb.addWorksheet(SHEET_EMPLOYEES);
    sheet.addRow(['Full name *', 'Mobile number *']);
    sheet.addRow(['Asha Rao', '9111111111']);
    const file = Buffer.from(await wb.xlsx.writeBuffer());
    await expect(parseEmployeeFile(file, XLSX_MIME)).rejects.toMatchObject({
      code: 'OLD_TEMPLATE',
    });
  });
});

describe('parseEmployeeFile — sheet selection fallback', () => {
  it('prefers a sheet named Employees over another sheet with a Full name header', async () => {
    const parsed = await parseEmployeeFile(
      await workbook(
        [
          {
            name: 'Other',
            rows: [
              ['Full name *', 'Mobile number *'],
              ['Wrong Person', '9222222222'],
            ],
          },
          {
            name: SHEET_EMPLOYEES,
            rows: [
              ['Full name *', 'Mobile number *'],
              ['Right Person', '9111111111'],
            ],
          },
        ],
        V2,
      ),
      XLSX_MIME,
    );
    expect(parsed.rows.map((r) => r.values.fullName)).toEqual(['Right Person']);
  });

  it('falls back to the sheet whose header has the Full name column', async () => {
    const parsed = await parseEmployeeFile(
      await workbook(
        [
          {
            name: 'Sheet1',
            rows: [
              ['Full name *', 'Mobile number *'],
              ['Asha Rao', '9111111111'],
            ],
          },
        ],
        V2,
      ),
      XLSX_MIME,
    );
    expect(parsed.rows[0].values.fullName).toBe('Asha Rao');
  });

  it('rejects a workbook with only the Lists sheet as unreadable', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet(SHEET_LISTS).getCell('Z1').value = TEMPLATE_VERSION_TEXT;
    const file = Buffer.from(await wb.xlsx.writeBuffer());
    await expect(parseEmployeeFile(file, XLSX_MIME)).rejects.toMatchObject({
      code: 'UNREADABLE',
    });
  });

  it('falls back to the first non-Lists sheet and then reports the missing required header', async () => {
    await expect(
      parseEmployeeFile(
        await workbook([{ name: 'Notes', rows: [['Mobile number *']] }], V2),
        XLSX_MIME,
      ),
    ).rejects.toMatchObject({
      code: 'MISSING_HEADER',
      message:
        "The column 'Full name' is missing. Please use the Excel template provided here.",
    });
  });
});
