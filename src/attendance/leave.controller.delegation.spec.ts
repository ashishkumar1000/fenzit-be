import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { LeaveController } from './leave.controller';
import { LeaveService } from './leave.service';
import { LeaveReadService } from './leave-read.service';
import { LeaveTypesService } from './leave-types.service';
import { LeaveBalanceService } from './leave-balance.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { ErrorCode } from '../common/enums/error-code.enum';

const REQUEST_ID = '9b2f8c1e-4a3d-4b2c-8d1e-2f3a4b5c6d7e';
const EMPLOYEE_ID = '00000000-0000-4000-8000-0000000000e1';

describe('LeaveController delegation (owner routes)', () => {
  const user: RequestUser = {
    userId: 'owner-uuid',
    tenantId: 'tenant-uuid',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  function build(overrides: {
    leaveService?: Partial<LeaveService>;
    leaveReadService?: Partial<LeaveReadService>;
    leaveTypesService?: Partial<LeaveTypesService>;
    leaveBalanceService?: Partial<LeaveBalanceService>;
  }) {
    const leaveService = {
      approve: jest.fn(),
      reject: jest.fn(),
      revoke: jest.fn(),
      applyOnBehalf: jest.fn(),
      ...overrides.leaveService,
    };
    const leaveReadService = {
      listForOwner: jest.fn(),
      readSummary: jest.fn(),
      previewRevoke: jest.fn(),
      readCoverage: jest.fn(),
      previewApplyOnBehalf: jest.fn(),
      ...overrides.leaveReadService,
    };
    const leaveTypesService = {
      setRequestType: jest.fn(),
      ...overrides.leaveTypesService,
    };
    const leaveBalanceService = {
      readEmployeeBalances: jest.fn(),
      applyCredit: jest.fn(),
      ...overrides.leaveBalanceService,
    };
    const controller = new LeaveController(
      leaveService as unknown as LeaveService,
      leaveReadService as unknown as LeaveReadService,
      leaveTypesService as unknown as LeaveTypesService,
      leaveBalanceService as unknown as LeaveBalanceService,
    );
    return {
      controller,
      leaveService,
      leaveReadService,
      leaveTypesService,
      leaveBalanceService,
    };
  }

  it('employeeBalances delegates to the balance read for that employee', async () => {
    const readEmployeeBalances = jest.fn().mockResolvedValue([]);
    const { controller } = build({
      leaveBalanceService: { readEmployeeBalances },
    });

    await expect(
      controller.employeeBalances(user, EMPLOYEE_ID),
    ).resolves.toEqual([]);
    expect(readEmployeeBalances).toHaveBeenCalledWith(user, EMPLOYEE_ID);
  });

  it('credit delegates to the balance service with the dto', async () => {
    const applyCredit = jest.fn().mockResolvedValue({ id: 'credit-1' });
    const { controller } = build({ leaveBalanceService: { applyCredit } });
    const dto = { employeeId: EMPLOYEE_ID, days: 1 } as never;

    await expect(controller.credit(user, dto)).resolves.toEqual({
      id: 'credit-1',
    });
    expect(applyCredit).toHaveBeenCalledWith(user, dto);
  });

  it('list delegates to the owner list with the query', async () => {
    const listForOwner = jest.fn().mockResolvedValue({ data: [] });
    const { controller } = build({ leaveReadService: { listForOwner } });
    const query = { status: 'pending' } as never;

    await expect(controller.list(user, query)).resolves.toEqual({ data: [] });
    expect(listForOwner).toHaveBeenCalledWith(user, query);
  });

  it('summary delegates to the summary read', async () => {
    const readSummary = jest.fn().mockResolvedValue({ counts: {} });
    const { controller } = build({ leaveReadService: { readSummary } });

    await expect(controller.summary(user)).resolves.toEqual({ counts: {} });
    expect(readSummary).toHaveBeenCalledWith(user);
  });

  it('previewRevoke delegates with the request id', async () => {
    const previewRevoke = jest.fn().mockResolvedValue({ action: 'revoke' });
    const { controller } = build({ leaveReadService: { previewRevoke } });

    await expect(controller.previewRevoke(user, REQUEST_ID)).resolves.toEqual({
      action: 'revoke',
    });
    expect(previewRevoke).toHaveBeenCalledWith(user, REQUEST_ID);
  });

  it('readCoverage delegates with the request id', async () => {
    const readCoverage = jest.fn().mockResolvedValue({ availableCount: 2 });
    const { controller } = build({ leaveReadService: { readCoverage } });

    await expect(controller.readCoverage(user, REQUEST_ID)).resolves.toEqual({
      availableCount: 2,
    });
    expect(readCoverage).toHaveBeenCalledWith(user, REQUEST_ID);
  });

  it('approve passes the note when present and null when omitted', async () => {
    const approve = jest.fn().mockResolvedValue({ status: 'approved' });
    const { controller } = build({ leaveService: { approve } });

    await controller.approve(user, REQUEST_ID, { note: '  ok  ' } as never);
    await controller.approve(user, REQUEST_ID, {} as never);

    expect(approve).toHaveBeenNthCalledWith(1, user, REQUEST_ID, '  ok  ');
    expect(approve).toHaveBeenNthCalledWith(2, user, REQUEST_ID, null);
  });

  it('reject passes the reason when present and null when omitted', async () => {
    const reject = jest.fn().mockResolvedValue({ status: 'rejected' });
    const { controller } = build({ leaveService: { reject } });

    await controller.reject(user, REQUEST_ID, { reason: 'busy' } as never);
    await controller.reject(user, REQUEST_ID, {} as never);

    expect(reject).toHaveBeenNthCalledWith(1, user, REQUEST_ID, 'busy');
    expect(reject).toHaveBeenNthCalledWith(2, user, REQUEST_ID, null);
  });

  it('revoke passes the required reason through', async () => {
    const revoke = jest.fn().mockResolvedValue({ revokedDates: [] });
    const { controller } = build({ leaveService: { revoke } });

    await controller.revoke(user, REQUEST_ID, {
      reason: 'no longer needed',
    } as never);

    expect(revoke).toHaveBeenCalledWith(user, REQUEST_ID, 'no longer needed');
  });

  it('setRequestType delegates with the request id and dto', async () => {
    const setRequestType = jest
      .fn()
      .mockResolvedValue({ requestId: REQUEST_ID });
    const { controller } = build({ leaveTypesService: { setRequestType } });
    const dto = { leaveTypeId: null } as never;

    await controller.setRequestType(user, REQUEST_ID, dto);

    expect(setRequestType).toHaveBeenCalledWith(user, REQUEST_ID, dto);
  });

  it('previewApplyOnBehalf delegates with the query', async () => {
    const previewApplyOnBehalf = jest.fn().mockResolvedValue({ ok: true });
    const { controller } = build({
      leaveReadService: { previewApplyOnBehalf },
    });
    const query = { employeeId: EMPLOYEE_ID } as never;

    await expect(controller.previewApplyOnBehalf(user, query)).resolves.toEqual(
      { ok: true },
    );
    expect(previewApplyOnBehalf).toHaveBeenCalledWith(user, query);
  });

  it('applyOnBehalf delegates with the v4 idempotency key', async () => {
    const applyOnBehalf = jest.fn().mockResolvedValue({ id: REQUEST_ID });
    const { controller } = build({ leaveService: { applyOnBehalf } });
    const dto = { employeeId: EMPLOYEE_ID } as never;

    await controller.applyOnBehalf(user, REQUEST_ID, dto);

    expect(applyOnBehalf).toHaveBeenCalledWith(user, dto, REQUEST_ID);
  });

  it.each([
    undefined,
    '',
    'not-a-uuid',
    '9b2f8c1e-4a3d-1b2c-8d1e-2f3a4b5c6d7e',
  ])(
    'applyOnBehalf rejects missing or non-v4 idempotency key %p with 422 before the service',
    (key) => {
      const applyOnBehalf = jest.fn();
      const { controller } = build({ leaveService: { applyOnBehalf } });

      let thrown: unknown;
      try {
        controller.applyOnBehalf(user, key, {} as never);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(HttpException);
      expect((thrown as HttpException).getStatus()).toBe(422);
      expect((thrown as HttpException).getResponse()).toMatchObject({
        error_code: ErrorCode.VALIDATION_ERROR,
      });
      expect(applyOnBehalf).not.toHaveBeenCalled();
    },
  );
});
