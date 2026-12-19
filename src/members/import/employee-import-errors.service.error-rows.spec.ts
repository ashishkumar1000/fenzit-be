import ExcelJS from 'exceljs';
import type { PoolClient } from 'pg';
import { Role } from '../../common/enums/role.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import type { EmployeeImportCheckService } from './employee-import.check.service';
import { EmployeeImportErrorsService } from './employee-import-errors.service';
import { IMPORT_COLUMNS } from './employee-import.columns';
import type { ImportRowDto } from './dto/validate-import.dto';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const ROWS: ImportRowDto[] = [
  { rowNumber: 2, fullName: 'Asha Rao' } as ImportRowDto,
  { rowNumber: 3, fullName: 'Ravi', mobile: '9111111111' } as ImportRowDto,
];

describe('EmployeeImportErrorsService — error-rows workbook', () => {
  it('re-validates the rows on the server and writes only the error rows with their issue text', async () => {
    const errorRows = jest.fn().mockResolvedValue({
      rows: ROWS,
      output: {
        results: [
          {
            rowNumber: 2,
            status: 'error',
            issues: [
              { column: 'Mobile', level: 'error', message: 'Enter a mobile.' },
            ],
          },
          { rowNumber: 3, status: 'ready', issues: [] },
        ],
        counts: { total: 2, ready: 1, warning: 0, error: 1 },
      },
    });
    const checks = { errorRows } as unknown as EmployeeImportCheckService;
    const tx = {
      query: jest.fn((sql: string) => {
        if (sql.includes('from public.attendance_offices o')) {
          return { rows: [{ name: 'HQ' }], rowCount: 1 };
        }
        if (sql.includes('from public.skills s')) {
          return { rows: [], rowCount: 0 };
        }
        throw new Error(`unclassified query: ${sql}`);
      }),
    };
    const pg = {
      withTransaction: (work: (client: PoolClient) => Promise<unknown>) =>
        work(tx as unknown as PoolClient),
    } as unknown as PgPoolFactory;
    const service = new EmployeeImportErrorsService(pg, checks);

    const file = await service.errorRowsFile(user, ROWS);

    expect(errorRows).toHaveBeenCalledWith(user, ROWS);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file as unknown as ArrayBuffer);
    const sheet = wb.getWorksheet('Employees');
    expect(sheet?.getCell('A3').value).toBe('Asha Rao');
    expect(sheet?.getRow(1).getCell(IMPORT_COLUMNS.length + 1).value).toBe(
      'What needs fixing?',
    );
    expect(sheet?.getRow(3).getCell(IMPORT_COLUMNS.length + 1).value).toBe(
      'Enter a mobile.',
    );
    expect(sheet?.getCell('A4').value).toBeNull();
  });

  it('refuses a caller with no company before validating or reading lists', async () => {
    const errorRows = jest.fn();
    const checks = { errorRows } as unknown as EmployeeImportCheckService;
    const withTransaction = jest.fn();
    const service = new EmployeeImportErrorsService(
      { withTransaction } as unknown as PgPoolFactory,
      checks,
    );

    await expect(
      service.errorRowsFile({ ...user, tenantId: null }, ROWS),
    ).rejects.toMatchObject({ status: 400 });
    expect(errorRows).not.toHaveBeenCalled();
    expect(withTransaction).not.toHaveBeenCalled();
  });
});
