import ExcelJS from 'exceljs';
import { HttpException, HttpStatus } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import type { StorageService } from '../storage/storage.service';
import { HolidaysService } from './holidays.service';

/**
 * Bulk-holiday offices cell (holidays.service.ts): comma/semicolon-only
 * input yields the "Name at least one office" row error, and the existing
 * offices-scoped holiday comparison skips an unchanged office set while
 * updating a changed one (the silent edit surface).
 */

const TENANT = '11111111-1111-4111-8111-111111111111';
const OFFICE_A = 'b0000000-0000-4000-8000-0000000000a1';
const OFFICE_B = 'b0000000-0000-4000-8000-0000000000b2';
const HOLIDAY_ID = 'h-1';
const TODAY = '2026-11-24';
const EXPECTED_OFFICE_ERROR =
  'Name at least one office, or leave the cell blank for every office.';

const owner: RequestUser = {
  userId: '55555555-5555-4555-8555-555555555555',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

async function sheetBuffer(rows: ExcelJS.CellValue[][]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Holidays');
  sheet.addRow([
    'Date',
    'Holiday Name',
    'Description (optional)',
    'Offices (optional)',
  ]);
  for (const row of rows) sheet.addRow(row);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

function existingHoliday() {
  return {
    d: '2026-10-02',
    name: 'Gandhi Jayanti',
    description: null,
    scope: 'offices',
    office_ids: [OFFICE_A, OFFICE_B],
    id: HOLIDAY_ID,
  };
}

function serviceOver(opts: { existing?: Array<Record<string, unknown>> } = {}) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const tx = {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('from public.attendance_offices o')) {
        return {
          rows: [
            { office_id: OFFICE_A, name: 'Andheri' },
            { office_id: OFFICE_B, name: 'Bandra' },
          ],
          rowCount: 2,
        };
      }
      if (sql.includes('coalesce(array_agg(ho.office_id::text)')) {
        const rows = opts.existing ?? [existingHoliday()];
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('update public.holidays')) {
        return {
          rows: [
            {
              id: HOLIDAY_ID,
              name: params[2],
              description: params[3],
              scope: params[4],
              holidayDate: '2026-10-02',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('delete from public.holiday_offices'))
        return { rows: [], rowCount: 0 };
      if (sql.includes('insert into public.holiday_offices'))
        return { rows: [], rowCount: 0 };
      throw new Error(`unexpected SQL: ${sql}`);
    }),
  };
  const pg = {
    withTransaction: async <T>(work: (client: unknown) => Promise<T>) =>
      work(tx),
  } as unknown as PgPoolFactory;
  const admin = {
    rpc: jest.fn().mockResolvedValue({ data: TODAY, error: null }),
    from: jest.fn(() => {
      throw new Error('unexpected supabase from');
    }),
  };
  const factory = {
    createAdmin: () => admin,
  } as unknown as SupabaseClientFactory;
  return {
    service: new HolidaysService(factory, {} as StorageService, pg),
    queries,
  };
}

describe('HolidaysService.bulkCreateHolidays office cells', () => {
  it('rejects a comma/semicolon-only offices cell with the row error and 422', async () => {
    const { service, queries } = serviceOver({ existing: [] });
    const file = await sheetBuffer([
      ['2026-10-02', 'Gandhi Jayanti', null, ' , ; ; '],
    ]);

    const err = await service
      .bulkCreateHolidays(owner, file)
      .catch((e: unknown) => e as HttpException);

    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    const body = err.getResponse() as {
      error_code: string;
      errors: Array<{ row: number; message: string }>;
    };
    expect(body.error_code).toBe(ErrorCode.ATTENDANCE_HOLIDAY_BULK_INVALID);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].row).toBe(2);
    expect(body.errors[0].message).toBe(EXPECTED_OFFICE_ERROR);
    expect(queries.some((q) => q.sql.includes('update public.holidays'))).toBe(
      false,
    );
  });

  it('skips an existing offices-scoped holiday when the office set is unchanged', async () => {
    const { service, queries } = serviceOver();
    const file = await sheetBuffer([
      ['2026-10-02', 'Gandhi Jayanti', null, 'Bandra; Andheri'],
    ]);

    const result = await service.bulkCreateHolidays(owner, file);

    expect(result).toEqual({
      created: 0,
      updated: 0,
      skipped: 1,
      holidays: [],
      updates: [],
    });
    expect(queries.some((q) => q.sql.includes('update public.holidays'))).toBe(
      false,
    );
    expect(
      queries.some((q) => q.sql.includes('insert into public.holiday_offices')),
    ).toBe(false);
  });

  it('updates an existing offices-scoped holiday when the office set changed', async () => {
    const { service, queries } = serviceOver();
    const file = await sheetBuffer([
      ['2026-10-02', 'Gandhi Jayanti', null, 'Andheri'],
    ]);

    const result = await service.bulkCreateHolidays(owner, file);

    expect(result).toEqual({
      created: 0,
      updated: 1,
      skipped: 0,
      holidays: [],
      updates: [
        {
          id: HOLIDAY_ID,
          date: '2026-10-02',
          name: 'Gandhi Jayanti',
          description: null,
          scope: 'offices',
          officeIds: [OFFICE_A],
        },
      ],
    });
    const update = queries.find((q) =>
      q.sql.includes('update public.holidays'),
    );
    expect(update?.params).toEqual([
      HOLIDAY_ID,
      TENANT,
      'Gandhi Jayanti',
      null,
      'offices',
    ]);
    const deleteOffices = queries.find((q) =>
      q.sql.includes('delete from public.holiday_offices'),
    );
    expect(deleteOffices?.params).toEqual([HOLIDAY_ID]);
    const insertOffices = queries.find((q) =>
      q.sql.includes('insert into public.holiday_offices'),
    );
    expect(insertOffices?.params).toEqual([HOLIDAY_ID, TENANT, [OFFICE_A]]);
  });
});
