import 'reflect-metadata';
import { CorrectionsController } from './corrections.controller';
import { CorrectionsService } from './corrections.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { Permission } from '../common/permissions/permissions';

const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

const EMPLOYEE_ID = '00000000-0000-4000-8000-0000000000e1';

describe('CorrectionsController (18-2)', () => {
  const owner: RequestUser = {
    userId: 'owner-uuid',
    tenantId: 'tenant-uuid',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  function controllerWith(service: Partial<CorrectionsService>) {
    return new CorrectionsController(service as unknown as CorrectionsService);
  }

  it('putCorrection delegates owner, params, dto and note to the service', async () => {
    const put = jest.fn().mockResolvedValue({ workDate: '2026-10-02' });
    const controller = controllerWith({ put });
    const dto = {
      status: 'present',
      note: '  corrected  ',
    } as never;

    await expect(
      controller.putCorrection(owner, EMPLOYEE_ID, '2026-10-02', dto),
    ).resolves.toEqual({ workDate: '2026-10-02' });
    expect(put).toHaveBeenCalledWith(
      owner,
      EMPLOYEE_ID,
      '2026-10-02',
      dto,
      '  corrected  ',
    );
  });

  it('removeCorrection delegates owner, employee id and work date', async () => {
    const remove = jest.fn().mockResolvedValue({ deleted: true });
    const controller = controllerWith({ remove });

    await expect(
      controller.removeCorrection(owner, EMPLOYEE_ID, '2026-10-02'),
    ).resolves.toEqual({ deleted: true });
    expect(remove).toHaveBeenCalledWith(owner, EMPLOYEE_ID, '2026-10-02');
  });

  it('listCorrections delegates owner, employee id query param and filters', async () => {
    const listOwner = jest.fn().mockResolvedValue({ data: [] });
    const controller = controllerWith({ listOwner });
    const query = { workDate: '2026-10-02', limit: 20 } as never;

    await expect(
      controller.listCorrections(owner, EMPLOYEE_ID, query),
    ).resolves.toEqual({ data: [] });
    expect(listOwner).toHaveBeenCalledWith(owner, EMPLOYEE_ID, query);
  });

  it('acknowledgeAttempts delegates owner, employee id and work date', async () => {
    const acknowledge = jest.fn().mockResolvedValue({ acknowledgedCount: 2 });
    const controller = controllerWith({ acknowledge });
    const dto = { employeeId: EMPLOYEE_ID, workDate: '2026-10-02' };

    await expect(
      controller.acknowledgeAttempts(owner, dto as never),
    ).resolves.toEqual({ acknowledgedCount: 2 });
    expect(acknowledge).toHaveBeenCalledWith(owner, EMPLOYEE_ID, '2026-10-02');
  });

  it('listMyCorrections delegates the caller and filters', async () => {
    const listMine = jest.fn().mockResolvedValue({ data: [] });
    const controller = controllerWith({ listMine });
    const query = { cursor: 'abc' } as never;

    await expect(controller.listMyCorrections(owner, query)).resolves.toEqual({
      data: [],
    });
    expect(listMine).toHaveBeenCalledWith(owner, query);
  });

  describe('route metadata', () => {
    it('is mounted at attendance', () => {
      expect(Reflect.getMetadata(PATH_METADATA, CorrectionsController)).toBe(
        'attendance',
      );
    });

    it.each([
      // 0 = GET, 1 = POST, 2 = PUT, 3 = DELETE
      ['putCorrection', 'corrections/:employeeId/:workDate', 2],
      ['removeCorrection', 'corrections/:employeeId/:workDate', 3],
      ['listCorrections', 'corrections', 0],
      ['acknowledgeAttempts', 'attempts/acknowledge', 1],
      ['listMyCorrections', 'me/corrections', 0],
    ])(
      '%s is wired as %s',
      (handler: keyof CorrectionsController, path: string, method: number) => {
        const proto = CorrectionsController.prototype[handler] as object;
        expect(Reflect.getMetadata(PATH_METADATA, proto)).toBe(path);
        expect(Reflect.getMetadata(METHOD_METADATA, proto)).toBe(method);
        expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto)).toBe(200);
      },
    );

    it.each([
      ['putCorrection', 'attendance.manage'],
      ['removeCorrection', 'attendance.manage'],
      ['listCorrections', 'attendance.read'],
      ['acknowledgeAttempts', 'attendance.manage'],
      ['listMyCorrections', 'attendance.own'],
    ])(
      '%s needs %s',
      (handler: keyof CorrectionsController, permission: Permission) => {
        const needed = Reflect.getMetadata(
          CAN_KEY,
          CorrectionsController.prototype[handler] as object,
        ) as Permission[];
        expect(needed).toEqual([permission]);
      },
    );
  });
});
