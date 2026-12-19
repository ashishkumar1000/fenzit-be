import Fastify from 'fastify';
import { IMPORT_COLUMNS } from './employee-import.columns';
import { parseEmployeeFile } from './employee-import.parse';
import { acceptXlsxBody } from '../../common/xlsx-body-parser';

const HEADERS = IMPORT_COLUMNS.map((c) => c.header);

const csvCell = (value: string): string =>
  /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

function csvText(
  values: Partial<Record<string, string>>,
  headers: string[] = HEADERS,
): string {
  const row = IMPORT_COLUMNS.map((c) => values[c.key] ?? '');
  return [headers.map(csvCell).join(','), row.map(csvCell).join(',')].join(
    '\r\n',
  );
}

const UTF8_CSV = 'text/csv; charset=utf-8';

describe('parseEmployeeFile (CSV upload)', () => {
  it('accepts text/csv; charset=utf-8 and keeps leading zeros as text', async () => {
    const csv = csvText({
      fullName: 'Asha Rao',
      mobile: '09876543210',
      employeeCode: '000123',
      bankAccount: '001234567890',
      uan: '001234567890',
    });
    const parsed = await parseEmployeeFile(Buffer.from(csv, 'utf8'), UTF8_CSV);
    expect(parsed.ignoredColumns).toEqual([]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({
      rowNumber: 2,
      numericColumns: [],
      values: {
        fullName: 'Asha Rao',
        mobile: '09876543210',
        employeeCode: '000123',
        bankAccount: '001234567890',
        uan: '001234567890',
      },
    });
  });

  it('accepts a plain text/csv content type and quoted fields containing commas or quotes', async () => {
    const parsed = await parseEmployeeFile(
      Buffer.from(
        csvText({
          fullName: 'Asha "Rao"',
          mobile: '9111111111',
          skills: 'AC Service, Electrician',
          office: 'Head Office',
        }),
        'utf8',
      ),
      'text/csv',
    );
    expect(parsed.rows[0].values).toMatchObject({
      fullName: 'Asha "Rao"',
      skills: 'AC Service, Electrician',
      office: 'Head Office',
    });
  });

  it('accepts a CSV saved as "CSV UTF-8" (BOM before the first header)', async () => {
    const csv = `\uFEFF${csvText({
      fullName: 'Asha Rao',
      mobile: '9111111111',
    })}`;
    const parsed = await parseEmployeeFile(Buffer.from(csv, 'utf8'), UTF8_CSV);
    expect(parsed.ignoredColumns).toEqual([]);
    expect(parsed.rows[0].values.fullName).toBe('Asha Rao');
  });

  it('marks unknown CSV headers as ignored and treats the error Issue column as known', async () => {
    const csv = csvText({ fullName: 'Asha Rao', mobile: '9111111111' }, [
      ...HEADERS,
      'Favourite colour',
      'Issue',
    ]);
    const parsed = await parseEmployeeFile(Buffer.from(csv, 'utf8'), UTF8_CSV);
    expect(parsed.ignoredColumns).toEqual(['Favourite colour']);
    expect(parsed.rows).toHaveLength(1);
  });

  it('rejects a CSV without the required headers', async () => {
    const csv = 'Full name *,Favourite colour\r\nAsha Rao,Blue\r\n';
    await expect(
      parseEmployeeFile(Buffer.from(csv, 'utf8'), UTF8_CSV),
    ).rejects.toMatchObject({
      code: 'MISSING_HEADER',
      message:
        "The column 'Mobile number' is missing. Please use the Excel template provided here.",
    });
  });

  it('rejects a CSV with only the header row as NO_ROWS', async () => {
    const csv = HEADERS.map(csvCell).join(',');
    await expect(
      parseEmployeeFile(Buffer.from(csv, 'utf8'), UTF8_CSV),
    ).rejects.toMatchObject({ code: 'NO_ROWS' });
  });

  it('still applies the 5 MB size cap to CSV uploads', async () => {
    const big = Buffer.alloc(5 * 1024 * 1024 + 1, 'a');
    await expect(parseEmployeeFile(big, UTF8_CSV)).rejects.toMatchObject({
      code: 'TOO_BIG',
      message: 'This file is too large. Please keep it under 5 MB.',
    });
  });
});

describe('request-level CSV body parser reaching the parse route', () => {
  let app: ReturnType<typeof Fastify>;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    acceptXlsxBody(app as unknown as Parameters<typeof acceptXlsxBody>[0]);
    app.post('/members/import/parse', async (request) => {
      const body = request.body;
      const contentType = String(request.headers['content-type'] ?? '');
      const parsed = await parseEmployeeFile(body as Buffer, contentType);
      return {
        isBuffer: Buffer.isBuffer(body),
        rows: parsed.rows,
      };
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('delivers text/csv; charset=utf-8 to the route as a Buffer with leading zeros kept', async () => {
    const csv = csvText({
      fullName: 'Asha Rao',
      mobile: '9111111111',
      employeeCode: '000123',
      bankAccount: '001234567890',
    });
    const res = await app.inject({
      method: 'POST',
      url: '/members/import/parse',
      headers: { 'content-type': UTF8_CSV },
      payload: csv,
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.isBuffer).toBe(true);
    expect(json.rows).toHaveLength(1);
    expect(json.rows[0].values).toMatchObject({
      employeeCode: '000123',
      bankAccount: '001234567890',
    });
  });
});
