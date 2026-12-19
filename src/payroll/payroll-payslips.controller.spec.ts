import 'reflect-metadata';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollPayslipsController } from './payroll-payslips.controller';
import type { PayrollPayslipsService } from './payroll-payslips.service';
import type { PayrollSalaryExportService } from './salary-export.service';
import type { AppModulesService } from '../app-modules/app-modules.service';

/**
 * PayrollPayslipsController delegation: admin list/export and PDF request
 * pass straight through; every /me route checks AppModulesService.assertEnabled
 * for 'payslips' BEFORE reading payslips, and the export streams the xlsx.
 */
const user: RequestUser = {
  userId: 'employee-1',
  tenantId: 'tenant-1',
  role: Role.TECHNICIAN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function setup() {
  const payslips = {
    adminList: jest.fn().mockResolvedValue(['slip']),
    ownHistory: jest.fn().mockResolvedValue(['mine']),
    ownPayslip: jest.fn().mockResolvedValue('my-slip'),
    requestPdfOwn: jest.fn().mockResolvedValue('own-pdf'),
    requestPdfFor: jest.fn().mockResolvedValue('admin-pdf'),
  };
  const exportService = {
    build: jest.fn().mockResolvedValue({
      file: Buffer.from('xlsx'),
      filename: 'salary-2026-10.xlsx',
    }),
  };
  const appModules = {
    assertEnabled: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new PayrollPayslipsController(
    payslips as unknown as PayrollPayslipsService,
    exportService as unknown as PayrollSalaryExportService,
    appModules as unknown as AppModulesService,
  );
  return { controller, payslips, exportService, appModules };
}

function reply() {
  const r = { type: jest.fn(), header: jest.fn(), send: jest.fn() };
  r.type.mockReturnValue(r);
  r.header.mockReturnValue(r);
  return r;
}

describe('PayrollPayslipsController — admin routes', () => {
  it('delegates adminList and requestPdfFor with user, id and month', async () => {
    const { controller, payslips } = setup();
    await expect(controller.adminList(user, '2026-10')).resolves.toEqual([
      'slip',
    ]);
    await expect(controller.requestPdfFor(user, 'm1', '2026-10')).resolves.toBe(
      'admin-pdf',
    );
    expect(payslips.adminList).toHaveBeenCalledWith(user, '2026-10');
    expect(payslips.requestPdfFor).toHaveBeenCalledWith(user, 'm1', '2026-10');
  });

  it('streams the salary export with the xlsx content type and filename', async () => {
    const { controller, exportService } = setup();
    const r = reply();
    await controller.export(user, '2026-10', r as never);
    expect(exportService.build).toHaveBeenCalledWith(user, '2026-10');
    expect(r.type).toHaveBeenCalledWith(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(r.header).toHaveBeenCalledWith(
      'content-disposition',
      'attachment; filename="salary-2026-10.xlsx"',
    );
    expect(r.header).toHaveBeenCalledWith('cache-control', 'no-store');
    expect(r.send).toHaveBeenCalledWith(Buffer.from('xlsx'));
  });

  it('writes no headers or body when the export refuses (no payslips)', async () => {
    const { controller, exportService } = setup();
    exportService.build.mockRejectedValue(new Error('no slips'));
    const r = reply();
    await expect(
      controller.export(user, '2026-10', r as never),
    ).rejects.toThrow('no slips');
    expect(r.type).not.toHaveBeenCalled();
    expect(r.send).not.toHaveBeenCalled();
  });
});

describe('PayrollPayslipsController — /me routes', () => {
  it('checks the payslips module before each self-service read/request', async () => {
    const { controller, payslips, appModules } = setup();
    const order: string[] = [];
    appModules.assertEnabled.mockImplementation(async (tenant, uid, mod) => {
      order.push(`check:${tenant}:${uid}:${mod}`);
    });
    payslips.ownHistory.mockImplementation(async () => {
      order.push('history');
      return ['mine'];
    });
    payslips.ownPayslip.mockImplementation(async () => {
      order.push('payslip');
      return 'my-slip';
    });
    payslips.requestPdfOwn.mockImplementation(async () => {
      order.push('pdf');
      return 'own-pdf';
    });

    await expect(controller.ownHistory(user)).resolves.toEqual(['mine']);
    await expect(controller.ownPayslip(user, '2026-10')).resolves.toBe(
      'my-slip',
    );
    await expect(controller.requestPdfOwn(user, '2026-10')).resolves.toBe(
      'own-pdf',
    );

    expect(order).toEqual([
      'check:tenant-1:employee-1:payslips',
      'history',
      'check:tenant-1:employee-1:payslips',
      'payslip',
      'check:tenant-1:employee-1:payslips',
      'pdf',
    ]);
    expect(payslips.ownPayslip).toHaveBeenCalledWith(user, '2026-10');
    expect(payslips.requestPdfOwn).toHaveBeenCalledWith(user, '2026-10');
  });

  it('refuses disabled Payslips before any service read or request', async () => {
    const { controller, payslips, appModules } = setup();
    appModules.assertEnabled.mockRejectedValue(
      new Error('APP_MODULE_DISABLED'),
    );
    await expect(controller.ownHistory(user)).rejects.toThrow(
      'APP_MODULE_DISABLED',
    );
    await expect(controller.ownPayslip(user, '2026-10')).rejects.toThrow(
      'APP_MODULE_DISABLED',
    );
    await expect(controller.requestPdfOwn(user, '2026-10')).rejects.toThrow(
      'APP_MODULE_DISABLED',
    );
    expect(payslips.ownHistory).not.toHaveBeenCalled();
    expect(payslips.ownPayslip).not.toHaveBeenCalled();
    expect(payslips.requestPdfOwn).not.toHaveBeenCalled();
  });
});
