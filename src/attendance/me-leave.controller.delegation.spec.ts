import 'reflect-metadata';
import { ForbiddenException, HttpException } from '@nestjs/common';
import { MeLeaveController } from './me-leave.controller';
import { LeaveService } from './leave.service';
import { LeaveReadService } from './leave-read.service';
import { LeaveTypesService } from './leave-types.service';
import { LeaveBalanceService } from './leave-balance.service';
import { AppModulesService } from '../app-modules/app-modules.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';

const REQUEST_ID = '9b2f8c1e-4a3d-4b2c-8d1e-2f3a4b5c6d7e';

describe('MeLeaveController delegation (employee routes)', () => {
  const user: RequestUser = {
    userId: 'employee-uuid',
    tenantId: 'tenant-uuid',
    role: Role.EMPLOYEE,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  function build(overrides: {
    leaveService?: Partial<LeaveService>;
    leaveReadService?: Partial<LeaveReadService>;
    leaveTypesService?: Partial<LeaveTypesService>;
    leaveBalanceService?: Partial<LeaveBalanceService>;
    assertEnabled?: jest.Mock;
  }) {
    const leaveService = {
      applyForSelf: jest.fn(),
      cancel: jest.fn(),
      ...overrides.leaveService,
    };
    const leaveReadService = {
      previewApply: jest.fn(),
      listMine: jest.fn(),
      previewCancel: jest.fn(),
      ...overrides.leaveReadService,
    };
    const leaveTypesService = {
      listEnabled: jest.fn(),
      ...overrides.leaveTypesService,
    };
    const leaveBalanceService = {
      readOwnBalances: jest.fn(),
      ...overrides.leaveBalanceService,
    };
    const assertEnabled =
      overrides.assertEnabled ?? jest.fn().mockResolvedValue(undefined);
    const controller = new MeLeaveController(
      leaveService as unknown as LeaveService,
      leaveReadService as unknown as LeaveReadService,
      leaveTypesService as unknown as LeaveTypesService,
      leaveBalanceService as unknown as LeaveBalanceService,
      { assertEnabled } as unknown as AppModulesService,
    );
    return {
      controller,
      leaveService,
      leaveReadService,
      leaveTypesService,
      leaveBalanceService,
      assertEnabled,
    };
  }

  it('listTypes returns the enabled catalog for the caller', async () => {
    const listEnabled = jest.fn().mockResolvedValue([]);
    const { controller } = build({ leaveTypesService: { listEnabled } });

    await expect(controller.listTypes(user)).resolves.toEqual([]);
    expect(listEnabled).toHaveBeenCalledWith(user);
  });

  it('balances returns the caller own derived balances', async () => {
    const readOwnBalances = jest.fn().mockResolvedValue([]);
    const { controller } = build({
      leaveBalanceService: { readOwnBalances },
    });

    await expect(controller.balances(user)).resolves.toEqual([]);
    expect(readOwnBalances).toHaveBeenCalledWith(user);
  });

  it('previewApply fills the defaults: full_day, null type and empty reason', async () => {
    const previewApply = jest.fn().mockResolvedValue({ ok: true });
    const { controller } = build({ leaveReadService: { previewApply } });

    await expect(
      controller.previewApply(user, {
        startDate: '2026-10-01',
        endDate: '2026-10-02',
      } as never),
    ).resolves.toEqual({ ok: true });

    expect(previewApply).toHaveBeenCalledWith(user, {
      startDate: '2026-10-01',
      endDate: '2026-10-02',
      part: 'full_day',
      leaveTypeId: null,
      reason: '',
    });
  });

  it('previewApply keeps an explicit part and leaveTypeId', async () => {
    const previewApply = jest.fn().mockResolvedValue({ ok: false });
    const { controller } = build({ leaveReadService: { previewApply } });

    await controller.previewApply(user, {
      startDate: '2026-10-01',
      endDate: '2026-10-01',
      part: 'first_half',
      leaveTypeId: 'type-uuid',
    } as never);

    expect(previewApply).toHaveBeenCalledWith(user, {
      startDate: '2026-10-01',
      endDate: '2026-10-01',
      part: 'first_half',
      leaveTypeId: 'type-uuid',
      reason: '',
    });
  });

  it('list delegates to the caller own history with the query', async () => {
    const listMine = jest.fn().mockResolvedValue({ data: [] });
    const { controller } = build({ leaveReadService: { listMine } });
    const query = { status: 'pending' } as never;

    await expect(controller.list(user, query)).resolves.toEqual({ data: [] });
    expect(listMine).toHaveBeenCalledWith(user, query);
  });

  it('previewCancel delegates with the request id', async () => {
    const previewCancel = jest.fn().mockResolvedValue({ action: 'keep' });
    const { controller } = build({ leaveReadService: { previewCancel } });

    await expect(controller.previewCancel(user, REQUEST_ID)).resolves.toEqual({
      action: 'keep',
    });
    expect(previewCancel).toHaveBeenCalledWith(user, REQUEST_ID);
  });

  it('cancel delegates with the request id', async () => {
    const cancel = jest.fn().mockResolvedValue({ cancelledDates: [] });
    const { controller } = build({ leaveService: { cancel } });

    await expect(controller.cancel(user, REQUEST_ID)).resolves.toEqual({
      cancelledDates: [],
    });
    expect(cancel).toHaveBeenCalledWith(user, REQUEST_ID);
  });

  it('apply checks the app module then delegates with the idempotency key', async () => {
    const patchOrder: string[] = [];
    const assertEnabled = jest.fn().mockImplementation(async () => {
      patchOrder.push('assertEnabled');
    });
    const applyForSelf = jest.fn().mockImplementation(async () => {
      patchOrder.push('apply');
      return { id: REQUEST_ID };
    });
    const { controller } = build({
      leaveService: { applyForSelf },
      assertEnabled,
    });
    const dto = { startDate: '2026-10-01', reason: 'family' } as never;

    await controller.apply(user, REQUEST_ID, dto);

    expect(assertEnabled).toHaveBeenCalledWith(
      'tenant-uuid',
      'employee-uuid',
      'apply_leave',
    );
    expect(applyForSelf).toHaveBeenCalledWith(user, dto, REQUEST_ID);
    expect(patchOrder).toEqual(['assertEnabled', 'apply']);
  });

  it.each([
    undefined,
    '',
    'not-a-uuid',
    '9b2f8c1e-4a3d-1b2c-8d1e-2f3a4b5c6d7e',
  ])(
    'apply rejects missing or non-v4 idempotency key %p with 422 after the module check',
    async (key) => {
      const applyForSelf = jest.fn();
      const { controller, assertEnabled } = build({
        leaveService: { applyForSelf },
      });

      const error = await controller
        .apply(user, key, {} as never)
        .catch((e: HttpException) => e);

      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(422);
      expect((error as HttpException).getResponse()).toMatchObject({
        error_code: ErrorCode.VALIDATION_ERROR,
      });
      expect(assertEnabled).toHaveBeenCalled();
      expect(applyForSelf).not.toHaveBeenCalled();
    },
  );

  it('apply does not delegate when the owner turned Apply leave off', async () => {
    const applyForSelf = jest.fn();
    const assertEnabled = jest
      .fn()
      .mockRejectedValue(
        new ForbiddenException({ error_code: 'APP_MODULE_DISABLED' }),
      );
    const { controller } = build({
      leaveService: { applyForSelf },
      assertEnabled,
    });

    await expect(
      controller.apply(user, undefined, {} as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(applyForSelf).not.toHaveBeenCalled();
  });
});
