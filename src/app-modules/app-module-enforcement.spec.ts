import { ForbiddenException } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { MeLeaveController } from '../attendance/me-leave.controller';
import { MonthlyController } from '../attendance/monthly.controller';
import { PayrollPayslipsController } from '../payroll/payroll-payslips.controller';
import { AppModulesService } from './app-modules.service';

/**
 * The API is the rule (SPEC-employee-app-visibility): the app hides a
 * component, but a stale snapshot, a notification tap or a direct call must
 * still be refused by the server. These cases pin the four gated employee
 * routes — the resolver is asked BEFORE the work, and a refusal never reaches
 * the service that does the work.
 */
const user: RequestUser = {
  userId: 'user-1',
  tenantId: 'tenant-A',
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const refusal = () =>
  new ForbiddenException({
    error_code: ErrorCode.APP_MODULE_DISABLED,
    message: 'Your company owner has turned off Payslips.',
  });

function appModules(assertEnabled: jest.Mock): AppModulesService {
  return { assertEnabled } as unknown as AppModulesService;
}

const idempotencyKey = '3f6f9a0e-3b2a-4a1c-8a3e-4c1b2d3e4f50';

describe('employee-app module refusals at the route', () => {
  it('refuses to file leave when apply_leave is off, without calling the service', async () => {
    const assertEnabled = jest.fn().mockRejectedValue(refusal());
    const leaveService = { applyForSelf: jest.fn() };
    const controller = new MeLeaveController(
      leaveService as never,
      {} as never,
      {} as never,
      {} as never,
      appModules(assertEnabled),
    );

    await expect(
      controller.apply(user, idempotencyKey, {} as never),
    ).rejects.toMatchObject({
      status: 403,
      response: { error_code: ErrorCode.APP_MODULE_DISABLED },
    });
    expect(assertEnabled).toHaveBeenCalledWith(
      'tenant-A',
      'user-1',
      'apply_leave',
    );
    expect(leaveService.applyForSelf).not.toHaveBeenCalled();
  });

  it('files leave normally when apply_leave is on', async () => {
    const assertEnabled = jest.fn().mockResolvedValue(undefined);
    const leaveService = {
      applyForSelf: jest.fn().mockResolvedValue({ id: 'l1' }),
    };
    const controller = new MeLeaveController(
      leaveService as never,
      {} as never,
      {} as never,
      {} as never,
      appModules(assertEnabled),
    );

    await expect(
      controller.apply(user, idempotencyKey, {} as never),
    ).resolves.toEqual({ id: 'l1' });
    expect(leaveService.applyForSelf).toHaveBeenCalledWith(
      user,
      {},
      idempotencyKey,
    );
  });

  it('refuses My month when my_month is off', async () => {
    const assertEnabled = jest.fn().mockRejectedValue(refusal());
    const monthly = { forMe: jest.fn() };
    const controller = new MonthlyController(
      monthly as never,
      appModules(assertEnabled),
    );

    await expect(
      controller.listMine(user, {
        from: '2026-11-01',
        to: '2026-11-30',
      }),
    ).rejects.toMatchObject({
      status: 403,
      response: { error_code: ErrorCode.APP_MODULE_DISABLED },
    });
    expect(assertEnabled).toHaveBeenCalledWith(
      'tenant-A',
      'user-1',
      'my_month',
    );
    expect(monthly.forMe).not.toHaveBeenCalled();
  });

  it('refuses the payslip history, one payslip and a PDF when payslips is off', async () => {
    const assertEnabled = jest.fn().mockRejectedValue(refusal());
    const payslips = {
      ownHistory: jest.fn(),
      ownPayslip: jest.fn(),
      requestPdfOwn: jest.fn(),
    };
    // The controller gained salaryExportService as its second dependency in
    // the salary-export change; these refusal cases must never reach it.
    const salaryExport = { build: jest.fn() };
    const controller = new PayrollPayslipsController(
      payslips as never,
      salaryExport as never,
      appModules(assertEnabled),
    );

    await expect(controller.ownHistory(user)).rejects.toMatchObject({
      status: 403,
    });
    await expect(controller.ownPayslip(user, '2026-11')).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      controller.requestPdfOwn(user, '2026-11'),
    ).rejects.toMatchObject({
      status: 403,
    });

    expect(assertEnabled).toHaveBeenCalledTimes(3);
    for (const call of assertEnabled.mock.calls) {
      expect(call).toEqual(['tenant-A', 'user-1', 'payslips']);
    }
    expect(payslips.ownHistory).not.toHaveBeenCalled();
    expect(payslips.ownPayslip).not.toHaveBeenCalled();
    expect(payslips.requestPdfOwn).not.toHaveBeenCalled();
    expect(salaryExport.build).not.toHaveBeenCalled();
  });
});
