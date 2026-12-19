import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { AppModulesController } from './app-modules.controller';
import { APP_MODULE_KEYS, type AppModuleMap } from './app-modules.types';
import type { AppModulesService } from './app-modules.service';

const employee: RequestUser = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const owner: RequestUser = {
  ...employee,
  userId: 'owner-1',
  role: Role.COMPANY_ADMIN,
  isOwner: true,
};

describe('AppModulesController routes', () => {
  let service: {
    resolveForUser: jest.Mock;
    getSettings: jest.Mock;
    listMembers: jest.Mock;
    getMember: jest.Mock;
    setCompanyModule: jest.Mock;
    setMemberModule: jest.Mock;
  };
  let controller: AppModulesController;

  beforeEach(() => {
    service = {
      resolveForUser: jest.fn().mockResolvedValue({}),
      getSettings: jest.fn().mockResolvedValue({}),
      listMembers: jest.fn().mockResolvedValue({}),
      getMember: jest.fn().mockResolvedValue({}),
      setCompanyModule: jest.fn().mockResolvedValue({}),
      setMemberModule: jest.fn().mockResolvedValue({}),
    };
    controller = new AppModulesController(
      service as unknown as AppModulesService,
    );
  });

  describe('getMine', () => {
    it('gives an owner every component without reading company overrides', async () => {
      const result = await controller.getMine(owner);

      expect(Object.keys(result.modules).sort()).toEqual(
        [...APP_MODULE_KEYS].sort(),
      );
      expect(Object.values(result.modules).every(Boolean)).toBe(true);
      expect(service.resolveForUser).not.toHaveBeenCalled();
    });

    it('resolves a company member from their tenant and user id', async () => {
      const modules = { payslips: false } as Partial<AppModuleMap>;
      service.resolveForUser.mockResolvedValue(modules);

      await expect(controller.getMine(employee)).resolves.toEqual({ modules });
      expect(service.resolveForUser).toHaveBeenCalledWith('tenant-1', 'user-1');
    });

    it('passes a null tenant through for a member with no company', async () => {
      const noCompany = { ...employee, tenantId: null };
      const modules = { create_jobs: false };
      service.resolveForUser.mockResolvedValue(modules);

      await expect(controller.getMine(noCompany)).resolves.toEqual({ modules });
      expect(service.resolveForUser).toHaveBeenCalledWith(null, 'user-1');
    });
  });

  it('delegates the settings, member reads and member detail', async () => {
    await controller.getSettings(owner);
    await controller.listMembers(owner, {
      q: 'asha',
      page: 2,
      pageSize: 10,
    });
    await controller.getMember(owner, 'user-2');

    expect(service.getSettings).toHaveBeenCalledWith(owner);
    expect(service.listMembers).toHaveBeenCalledWith(owner, {
      q: 'asha',
      page: 2,
      pageSize: 10,
    });
    expect(service.getMember).toHaveBeenCalledWith(owner, 'user-2');
  });

  it('sets the company module from the global route', async () => {
    service.setCompanyModule.mockResolvedValue({
      moduleKey: 'payslips',
      enabled: false,
    });

    await expect(
      controller.setGlobal(owner, { moduleKey: 'payslips', enabled: false }),
    ).resolves.toEqual({ moduleKey: 'payslips', enabled: false });
    expect(service.setCompanyModule).toHaveBeenCalledWith(
      owner,
      'payslips',
      false,
    );
  });

  it('forwards true, false and a cleared override (null) for one member', async () => {
    await controller.setForMember(owner, 'user-2', {
      moduleKey: 'payslips',
      enabled: true,
    });
    await controller.setForMember(owner, 'user-2', {
      moduleKey: 'payslips',
      enabled: false,
    });
    await controller.setForMember(owner, 'user-2', {
      moduleKey: 'payslips',
    });

    expect(service.setMemberModule.mock.calls).toEqual([
      [owner, 'user-2', 'payslips', true],
      [owner, 'user-2', 'payslips', false],
      [owner, 'user-2', 'payslips', null],
    ]);
  });
});
