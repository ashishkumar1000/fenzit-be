import { CAN_KEY } from '../common/decorators/can.decorator';
import { ANY_MEMBER_KEY } from '../common/decorators/any-member.decorator';
import { MembersController } from './members.controller';
import { MembersService } from './members.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';

/**
 * The permission each handler needs. A route that loses its @Can would open to
 * every signed-in person, so the table is the requirement, not the decorators.
 */
const REQUIRED: Record<string, string[]> = {
  list: ['member.read'],
  listPaged: ['member.read'],
  getMember: ['member.read'],
  changeRole: ['member.change_role'],
  setJobSettings: ['member.job_settings'],
  getEmployment: ['member.employment'],
  updateEmployment: ['member.employment'],
  setActive: ['member.deactivate'],
  setManager: ['member.manager'],
  remove: ['member.remove'],
  disable: ['user.disable'],
  enable: ['user.disable'],
  auditLog: ['audit.read'],
};

const caller: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

describe('MembersController', () => {
  const handlers = Object.getOwnPropertyNames(
    MembersController.prototype,
  ).filter((name) => name !== 'constructor');

  it('lists the handlers this spec knows, so a new route cannot skip the table', () => {
    expect(handlers.sort()).toEqual(Object.keys(REQUIRED).sort());
  });

  it.each(Object.entries(REQUIRED))(
    '%s needs exactly the permissions the requirement names',
    (name, permissions) => {
      const handler =
        MembersController.prototype[name as keyof MembersController];
      expect(Reflect.getMetadata(CAN_KEY, handler)).toEqual(permissions);
    },
  );

  it.each(handlers)('%s is never open to every signed-in person', (name) => {
    const handler =
      MembersController.prototype[name as keyof MembersController];
    expect(Reflect.getMetadata(ANY_MEMBER_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata(CAN_KEY, handler)).toBeDefined();
  });

  it('passes the caller, not a client-chosen company, to the service on list', async () => {
    const service = { list: jest.fn().mockResolvedValue([]) };
    const controller = new MembersController(
      service as unknown as MembersService,
    );
    await controller.list(caller);
    expect(service.list).toHaveBeenCalledWith(caller);
  });

  it('turns a disable into a disable, and an enable into an enable', async () => {
    const service = {
      setDisabled: jest.fn().mockResolvedValue({ userId: 'p', disabled: true }),
    };
    const controller = new MembersController(
      service as unknown as MembersService,
    );
    await controller.disable(caller, 'p');
    expect(service.setDisabled).toHaveBeenLastCalledWith(caller, 'p', true);
    await controller.enable(caller, 'p');
    expect(service.setDisabled).toHaveBeenLastCalledWith(caller, 'p', false);
  });

  function withService(service: Record<string, jest.Mock>) {
    return new MembersController(service as unknown as MembersService);
  }

  it('delegates the paged list with the caller and query', async () => {
    const listPaged = jest.fn().mockResolvedValue({ data: [] });
    const query = { page: 2, pageSize: 5 } as never;
    await withService({ listPaged }).listPaged(caller, query);
    expect(listPaged).toHaveBeenCalledWith(caller, query);
  });

  it('delegates getMember with the path userId', async () => {
    const getMember = jest.fn().mockResolvedValue({});
    await withService({ getMember }).getMember(caller, 'u-1');
    expect(getMember).toHaveBeenCalledWith(caller, 'u-1');
  });

  it('delegates setActive with the body active flag', async () => {
    const setActive = jest.fn().mockResolvedValue({});
    const controller = withService({ setActive });
    await controller.setActive(caller, 'u-1', { active: false });
    expect(setActive).toHaveBeenCalledWith(caller, 'u-1', false);
    await controller.setActive(caller, 'u-1', { active: true });
    expect(setActive).toHaveBeenLastCalledWith(caller, 'u-1', true);
  });

  it('delegates changeRole with the new role', async () => {
    const changeRole = jest.fn().mockResolvedValue({});
    await withService({ changeRole }).changeRole(caller, 'u-1', {
      role: Role.VIEWER,
    });
    expect(changeRole).toHaveBeenCalledWith(caller, 'u-1', Role.VIEWER);
  });

  it('delegates setManager with a member id or null', async () => {
    const setManager = jest.fn().mockResolvedValue({});
    const controller = withService({ setManager });
    await controller.setManager(caller, 'u-1', {
      managerId: 'm-1',
    });
    expect(setManager).toHaveBeenCalledWith(caller, 'u-1', 'm-1');
    await controller.setManager(caller, 'u-1', { managerId: null });
    expect(setManager).toHaveBeenLastCalledWith(caller, 'u-1', null);
  });

  it('delegates setJobSettings with exactly the two switches, dropping extras', async () => {
    const setJobSettings = jest.fn().mockResolvedValue({});
    await withService({ setJobSettings }).setJobSettings(caller, 'u-1', {
      canCreateJobs: true,
      jobApprovalRequired: false,
      employeeCode: 'EMP-999',
      role: Role.COMPANY_ADMIN,
    } as never);
    expect(setJobSettings).toHaveBeenCalledWith(caller, 'u-1', {
      canCreateJobs: true,
      jobApprovalRequired: false,
    });
    expect(Object.keys(setJobSettings.mock.calls[0][2])).toEqual([
      'canCreateJobs',
      'jobApprovalRequired',
    ]);
  });

  it('delegates getEmployment with the path userId', async () => {
    const getEmployment = jest.fn().mockResolvedValue({});
    await withService({ getEmployment }).getEmployment(caller, 'u-1');
    expect(getEmployment).toHaveBeenCalledWith(caller, 'u-1');
  });

  it('delegates updateEmployment with the validated body', async () => {
    const updateEmployment = jest.fn().mockResolvedValue({});
    const dto = { designation: 'Lead' } as never;
    await withService({ updateEmployment }).updateEmployment(
      caller,
      'u-1',
      dto,
    );
    expect(updateEmployment).toHaveBeenCalledWith(caller, 'u-1', dto);
  });

  it('awaits remove before resolving', async () => {
    const remove = jest.fn().mockResolvedValue(undefined);
    await expect(
      withService({ remove }).remove(caller, 'u-1'),
    ).resolves.toBeUndefined();
    expect(remove).toHaveBeenCalledWith(caller, 'u-1');
  });

  it('delegates auditLog with the parsed query values', async () => {
    const auditLog = jest.fn().mockResolvedValue([]);
    await withService({ auditLog }).auditLog(caller, {
      limit: 25,
      before: '2026-12-01T00:00:00.000Z',
      beforeId: 'id-1',
    });
    expect(auditLog).toHaveBeenCalledWith(
      caller,
      25,
      '2026-12-01T00:00:00.000Z',
      'id-1',
    );
  });
});
