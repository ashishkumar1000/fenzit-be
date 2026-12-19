import 'reflect-metadata';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollRunController } from './payroll-run.controller';
import type { PayrollRunService } from './payroll-run.service';
import type { PayrollApproveService } from './payroll-approve.service';
import type { PayrollRunOverrideService } from './payroll-run-override.service';

/**
 * PayrollRunController delegation and ordering: approve must finish before
 * the fresh run status is read (and must not read status when approval is
 * refused), listOverrides maps empty query values to undefined, and clear
 * override resolves void after awaiting the service.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

function setup() {
  const runs = {
    enqueue: jest.fn().mockResolvedValue('queued'),
    list: jest.fn().mockResolvedValue(['run']),
    status: jest.fn().mockResolvedValue('status'),
  };
  const approve = { approve: jest.fn().mockResolvedValue(undefined) };
  const overrides = {
    save: jest.fn().mockResolvedValue('override'),
    list: jest.fn().mockResolvedValue({ rows: [] }),
    clear: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new PayrollRunController(
    runs as unknown as PayrollRunService,
    approve as unknown as PayrollApproveService,
    overrides as unknown as PayrollRunOverrideService,
  );
  return { controller, runs, approve, overrides };
}

describe('PayrollRunController — delegation', () => {
  it('enqueues, lists, reads status, saves and clears an override', async () => {
    const { controller, runs, overrides } = setup();
    const dto = { month: '2026-10' };
    const overrideDto = {
      month: '2026-10',
      field: 'pfEmployee',
      amount: '0.00',
    };

    await expect(controller.enqueue(user, dto as never)).resolves.toBe(
      'queued',
    );
    await expect(controller.list(user)).resolves.toEqual(['run']);
    await expect(controller.status(user, 'r1')).resolves.toBe('status');
    await expect(
      controller.saveOverride(user, 'u1', overrideDto as never),
    ).resolves.toBe('override');
    await expect(
      controller.clearOverride(user, 'u1', '2026-10', 'pfEmployee'),
    ).resolves.toBeUndefined();

    expect(runs.enqueue).toHaveBeenCalledWith(user, dto);
    expect(runs.list).toHaveBeenCalledWith(user);
    expect(runs.status).toHaveBeenCalledWith(user, 'r1');
    expect(overrides.save).toHaveBeenCalledWith(user, 'u1', overrideDto);
    expect(overrides.clear).toHaveBeenCalledWith(
      user,
      'u1',
      '2026-10',
      'pfEmployee',
    );
  });
});

describe('PayrollRunController.approve', () => {
  it('approves first and then returns the refreshed run status', async () => {
    const { controller, runs, approve } = setup();
    const order: string[] = [];
    approve.approve.mockImplementation(async () => {
      order.push('approve');
    });
    runs.status.mockImplementation(async () => {
      order.push('status');
      return 'approved-status';
    });
    await expect(controller.approve(user, 'r1')).resolves.toBe(
      'approved-status',
    );
    expect(order).toEqual(['approve', 'status']);
    expect(approve.approve).toHaveBeenCalledWith(user, 'r1');
    expect(runs.status).toHaveBeenCalledWith(user, 'r1');
  });

  it('never reads status when approval is refused', async () => {
    const { controller, runs, approve } = setup();
    approve.approve.mockRejectedValue(new Error('not latest run'));
    await expect(controller.approve(user, 'r1')).rejects.toThrow(
      'not latest run',
    );
    expect(runs.status).not.toHaveBeenCalled();
  });
});

describe('PayrollRunController.listOverrides', () => {
  it.each([
    [undefined, undefined, {}],
    ['', '', {}],
    ['u1', undefined, { userId: 'u1' }],
    [undefined, 'tds', { field: 'tds' }],
    ['u1', 'pfEmployee', { userId: 'u1', field: 'pfEmployee' }],
  ])(
    'maps userId=%p field=%p to filters %p',
    async (userId, field, expected) => {
      const { controller, overrides } = setup();
      await controller.listOverrides(user, '2026-10', userId, field);
      expect(overrides.list).toHaveBeenCalledWith(user, '2026-10', expected);
    },
  );
});
