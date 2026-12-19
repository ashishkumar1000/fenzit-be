import ExcelJS from 'exceljs';
import type { PoolClient } from 'pg';
import {
  FAILED_ROWS_FILENAME,
  FAILED_ROWS_MIME,
  buildFailedRowsWorkbook,
} from './employee-import-failed-rows';

const TENANT = 'tenant-1';
const BATCH = 'batch-1';

function fakeTx(
  res: {
    rows: {
      row_number: number;
      employee_name: string | null;
      issue: string | null;
    }[];
    rowCount?: number;
  },
  error?: Error,
) {
  const query = jest.fn(async (sql: string, params: unknown[]) => {
    if (
      !sql.includes('from public.employee_import_rows r') ||
      !sql.includes('join public.employee_import_batches b') ||
      !sql.includes('r.tenant_id = $2') ||
      !sql.includes('b.tenant_id = r.tenant_id') ||
      !sql.includes("r.status in ('failed', 'skipped')")
    ) {
      throw new Error(`Unexpected statement: ${sql}`);
    }
    expect(params).toHaveLength(2);
    if (error) throw error;
    return { ...res, rowCount: res.rowCount ?? res.rows.length };
  });
  return { tx: { query } as unknown as PoolClient, query };
}

async function load(buffer: Buffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as Parameters<typeof wb.xlsx.load>[0]);
  return wb;
}

describe('buildFailedRowsWorkbook', () => {
  it('exports the stable file name and MIME', () => {
    expect(FAILED_ROWS_FILENAME).toBe('fenzit-employees-failed-rows.xlsx');
    expect(FAILED_ROWS_MIME).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
  });

  it('returns null when the batch has no failed or skipped rows', async () => {
    const { tx, query } = fakeTx({ rows: [], rowCount: 0 });
    await expect(
      buildFailedRowsWorkbook(tx, TENANT, BATCH),
    ).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('r.tenant_id = $2');
    expect(sql).toContain("r.status in ('failed', 'skipped')");
    expect(params).toEqual([BATCH, TENANT]);
  });

  it('builds a result sheet with row number, name and escaped issue text', async () => {
    const { tx, query } = fakeTx({
      rows: [
        {
          row_number: 2,
          employee_name: 'Asha Rao',
          issue: 'Mobile is invalid.',
        },
        { row_number: 4, employee_name: '=SUM(A1)', issue: '-Fix the name' },
        { row_number: 5, employee_name: null, issue: null },
      ],
    });
    const file = await buildFailedRowsWorkbook(tx, TENANT, BATCH);
    expect(file).not.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual([BATCH, TENANT]);

    const wb = await load(file!);
    expect(wb.creator).toBe('Fenzit');
    const sheet = wb.getWorksheet('Employees Not Added')!;
    expect(sheet.getRow(1).getCell(1).value).toBe('Row Number');
    expect(sheet.getRow(1).getCell(2).value).toBe('Employee Name');
    expect(sheet.getRow(1).getCell(3).value).toBe('Reason Not Added');
    expect(sheet.getRow(1).font).toMatchObject({ bold: true });

    expect(sheet.getRow(2).getCell(1).value).toBe(2);
    expect(sheet.getRow(2).getCell(2).value).toBe('Asha Rao');
    expect(sheet.getRow(2).getCell(3).value).toBe('Mobile is invalid.');
    expect(sheet.getRow(3).getCell(1).value).toBe(4);
    expect(sheet.getRow(3).getCell(2).value).toBe("'=SUM(A1)");
    expect(sheet.getRow(3).getCell(3).value).toBe("'-Fix the name");
    expect(sheet.getRow(4).getCell(1).value).toBe(5);
    expect(sheet.getRow(4).getCell(2).value).toBe('');
    expect(sheet.getRow(4).getCell(3).value).toBe('');
    expect(sheet.getColumn(2).width).toBe(30);
    expect(sheet.getColumn(3).width).toBe(70);
  });

  it('propagates a database failure instead of returning an empty file', async () => {
    const { tx } = fakeTx({ rows: [] }, new Error('db down'));
    await expect(buildFailedRowsWorkbook(tx, TENANT, BATCH)).rejects.toThrow(
      'db down',
    );
  });
});
