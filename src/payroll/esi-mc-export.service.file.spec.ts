import * as XLSX from 'xlsx';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollEsiMcExportService } from './esi-mc-export.service';

/**
 * PayrollEsiMcExportService.build happy-path file output: the .xls holds only
 * insured, non-excluded slips, warns for a blank ESI number, keeps the six
 * text columns, and returns the ascii-safe filename. Query-shape dispatch
 * throws on any unexpected table or select.
 */
const TENANT = 'tenant-1';
const MONTH = '2026-10';
const adminUser: RequestUser = {
  userId: 'admin-1',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const slipRow = (over: Record<string, unknown> = {}) => ({
  membership_id: 'm1',
  employee_name: 'Asha Rao',
  paid_days: '30',
  esi_wages: '20000.00',
  ...over,
});

function tableChain(result: { data: unknown; error: unknown }) {
  const qb: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'order', 'in']) {
    qb[m] = jest.fn(() => qb);
  }
  qb['range'] = jest.fn(() => Promise.resolve(result));
  qb['then'] = (
    resolve: (v: unknown) => unknown,
    reject: (e: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  return qb;
}

function setup() {
  const from = jest.fn((table: string) => {
    if (table === 'payroll_payslips') {
      const qb = tableChain({
        data: [
          slipRow(),
          slipRow({
            membership_id: 'm2',
            employee_name: 'Excluded Person',
          }),
          slipRow({
            membership_id: 'm3',
            employee_name: 'No Number',
          }),
        ],
        error: null,
      });
      const select = qb['select'] as jest.Mock;
      select.mockImplementation((cols: string) => {
        if (cols !== 'membership_id, employee_name, paid_days, esi_wages') {
          throw new Error(`unexpected payslip select ${cols}`);
        }
        return qb;
      });
      return qb;
    }
    if (table === 'memberships') {
      return tableChain({
        data: [
          { id: 'm1', esi_number: '5500000001' },
          { id: 'm2', esi_number: '5500000002' },
          { id: 'm3', esi_number: null },
        ],
        error: null,
      });
    }
    if (table === 'payroll_esi_exclusions') {
      return tableChain({
        data: [{ membership_id: 'm2' }],
        error: null,
      });
    }
    throw new Error(`unexpected table ${table}`);
  });
  const factory = { createAdmin: jest.fn(() => ({ from })) };
  return {
    service: new PayrollEsiMcExportService(factory as never),
  };
}

describe('PayrollEsiMcExportService.build — .xls output', () => {
  it('builds a real .xls from the insured slips, leaving excluded people out', async () => {
    const { service } = setup();
    const out = await service.build(adminUser, MONTH);
    expect(out.filename).toBe(`esic-mc-${MONTH}.xls`);
    expect(out.rows).toBe(1);
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).toContain('No Number');
    expect([...out.file.subarray(0, 4)]).toEqual([0xd0, 0xcf, 0x11, 0xe0]);
    const wb = XLSX.read(out.file, { type: 'buffer', raw: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const grid = XLSX.utils.sheet_to_json<string[]>(ws, {
      header: 1,
      raw: true,
    });
    expect(grid[1].slice(0, 4)).toEqual([
      '5500000001',
      'Asha Rao',
      '30',
      '20000',
    ]);
  });
});
