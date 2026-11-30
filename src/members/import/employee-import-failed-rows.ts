import ExcelJS from 'exceljs';
import type { PoolClient } from 'pg';
import { escapeFormula } from '../../common/spreadsheet/formula-escape';

export const FAILED_ROWS_FILENAME = 'fenzit-employees-failed-rows.xlsx';
export const FAILED_ROWS_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * Rows of one batch that did not import, as a result sheet (plan 7 P10): failed
 * during the run, and skipped at the check (review D3). Raw values are not
 * stored (privacy), so the file holds only the row number, the name and the
 * issue. It is NOT an upload template: its columns are result columns, not
 * catalogue headers.
 */
export async function buildFailedRowsWorkbook(
  tx: PoolClient,
  tenantId: string,
  batchId: string,
): Promise<Buffer | null> {
  const res = await tx.query<{
    row_number: number;
    employee_name: string | null;
    issue: string | null;
  }>(
    `select r.row_number, r.employee_name, r.issue
       from public.employee_import_rows r
       join public.employee_import_batches b on b.id = r.batch_id and b.tenant_id = r.tenant_id
      where r.batch_id = $1 and r.tenant_id = $2 and r.status in ('failed', 'skipped')
      order by r.row_number`,
    [batchId, tenantId],
  );
  if (!res.rowCount) return null;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Fenzit';
  const sheet = workbook.addWorksheet('Employees Not Added');
  sheet.addRow(['Row Number', 'Employee Name', 'Reason Not Added']).font = {
    bold: true,
  };
  for (const r of res.rows) {
    sheet.addRow([
      r.row_number,
      escapeFormula(r.employee_name ?? ''),
      escapeFormula(r.issue ?? ''),
    ]);
  }
  sheet.getColumn(2).width = 30;
  sheet.getColumn(3).width = 70;
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
