import 'reflect-metadata';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PayrollStatutoryController } from './payroll-statutory.controller';
import type { PayrollPfConfigService } from './pf-config.service';
import type { PayrollPfExclusionService } from './pf-exclusion.service';

/**
 * PayrollStatutoryController delegation: PF switch and exclusion routes pass
 * the current user/target/dto to their services, and the read-only TDS route
 * answers the FY constants without touching any service.
 */
const user: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

describe('PayrollStatutoryController', () => {
  function setup() {
    const config = {
      list: jest.fn().mockResolvedValue(['pf']),
      save: jest.fn().mockResolvedValue('saved'),
    };
    const exclusion = {
      list: jest.fn().mockResolvedValue('exclusions'),
      read: jest.fn().mockResolvedValue('one'),
      save: jest.fn().mockResolvedValue('saved-exclusion'),
    };
    const controller = new PayrollStatutoryController(
      config as unknown as PayrollPfConfigService,
      exclusion as unknown as PayrollPfExclusionService,
    );
    return { controller, config, exclusion };
  }

  it('delegates pf-config list and save', async () => {
    const { controller, config } = setup();
    const dto = { effectiveFrom: '2026-09-01', covered: true };
    await expect(controller.list(user)).resolves.toEqual(['pf']);
    await expect(controller.save(user, dto as never)).resolves.toBe('saved');
    expect(config.list).toHaveBeenCalledWith(user);
    expect(config.save).toHaveBeenCalledWith(user, dto);
  });

  it('delegates exclusion list, read and save', async () => {
    const { controller, exclusion } = setup();
    const dto = { excluded: true };
    await expect(controller.listExclusions(user)).resolves.toBe('exclusions');
    await expect(controller.readExclusion(user, 'u1')).resolves.toBe('one');
    await expect(
      controller.saveExclusion(user, 'u1', dto as never),
    ).resolves.toBe('saved-exclusion');
    expect(exclusion.list).toHaveBeenCalledWith(user);
    expect(exclusion.read).toHaveBeenCalledWith(user, 'u1');
    expect(exclusion.save).toHaveBeenCalledWith(user, 'u1', dto);
  });

  it('answers the FY 2026-27 TDS constants read-only', () => {
    const { controller } = setup();
    const view = controller.tdsConfig();
    expect(view).toMatchObject({
      taxYear: 'FY 2026-27',
      regime: 'new',
      rebate: { section: 's.157', residentOnly: true },
      cessRatePercent: 4,
    });
    expect(view.slabs).not.toHaveLength(0);
  });
});
