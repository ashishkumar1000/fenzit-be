import ExcelJS from 'exceljs';
import type { PoolClient } from 'pg';
import { Role } from '../../common/enums/role.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import type { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import { EmployeeImportService, readLists } from './employee-import.service';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function fakeTx(
  offices: string[],
  skills: string[],
): { tx: PoolClient; calls: Array<{ sql: string; params?: unknown[] }> } {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const tx = {
    query: jest.fn((sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (sql.includes('from public.attendance_offices o')) {
        return {
          rows: offices.map((name) => ({ name })),
          rowCount: offices.length,
        };
      }
      if (sql.includes('from public.skills s')) {
        return {
          rows: skills.map((name) => ({ name })),
          rowCount: skills.length,
        };
      }
      throw new Error(`unclassified query: ${sql}`);
    }),
  } as unknown as PoolClient;
  return { tx, calls };
}

describe('EmployeeImportService — template lists', () => {
  it('readLists returns only the live offices of the company and the active skills in order', async () => {
    const { tx, calls } = fakeTx(['HQ', 'Branch'], ['Plumbing', 'Electrical']);

    await expect(readLists(tx, 'tenant-A')).resolves.toEqual({
      offices: ['HQ', 'Branch'],
      skills: ['Plumbing', 'Electrical'],
    });
    expect(calls[0].sql).toContain('archived_at is null');
    expect(calls[0].params).toEqual(['tenant-A']);
    expect(calls[1].sql).toContain('is_active');
    expect(calls[1].sql).toContain('order by s.sort_order, s.name');
  });

  it('buildTemplate embeds the company offices and active skills in the Lists sheet', async () => {
    const { tx } = fakeTx(['HQ'], ['Plumbing']);
    const pg = {
      withTransaction: (work: (client: PoolClient) => Promise<unknown>) =>
        work(tx),
    } as unknown as PgPoolFactory;
    const service = new EmployeeImportService(pg);

    const file = await service.buildTemplate(user);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file as unknown as ArrayBuffer);
    const lists = wb.getWorksheet('Lists');
    expect(lists?.getCell('B2').value).toBe('HQ');
    expect(lists?.getCell('C2').value).toBe('Plumbing');
  });

  it('buildTemplate refuses a caller with no company before reading the lists', async () => {
    const withTransaction = jest.fn();
    const service = new EmployeeImportService({
      withTransaction,
    } as unknown as PgPoolFactory);

    await expect(
      service.buildTemplate({ ...user, tenantId: null }),
    ).rejects.toMatchObject({ status: 400 });
    expect(withTransaction).not.toHaveBeenCalled();
  });
});
