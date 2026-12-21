import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { EnrolmentsController } from './enrolments.controller';
import { EnrolmentsService } from './enrolments.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { Permission } from '../common/permissions/permissions';

const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

const EMPLOYEE_ID = '00000000-0000-4000-8000-0000000000e1';

describe('EnrolmentsController (story 15-7)', () => {
  const user: RequestUser = {
    userId: 'owner-uuid',
    tenantId: 'tenant-uuid',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'mock-jwt',
  };

  function controllerWith(service: Partial<EnrolmentsService>) {
    return new EnrolmentsController(service as unknown as EnrolmentsService);
  }

  describe('delegation', () => {
    it('listEnrolments passes the user and includeHistory flag', async () => {
      const listEnrolments = jest.fn().mockResolvedValue([]);
      const controller = controllerWith({ listEnrolments });

      await expect(controller.listEnrolments(user)).resolves.toEqual([]);
      expect(listEnrolments).toHaveBeenCalledWith(user, false);
      await controller.listEnrolments(user, 'true');
      expect(listEnrolments).toHaveBeenLastCalledWith(user, true);
    });

    it('setEnrolment passes the user, validated employee id and dto', async () => {
      const setEnrolment = jest
        .fn()
        .mockResolvedValue({ attendanceEnabled: true });
      const controller = controllerWith({ setEnrolment });
      const dto = { officeId: 'office-uuid' } as never;

      await expect(
        controller.setEnrolment(user, EMPLOYEE_ID, dto),
      ).resolves.toEqual({ attendanceEnabled: true });
      expect(setEnrolment).toHaveBeenCalledWith(user, EMPLOYEE_ID, dto);
    });

    it('reassignOffice passes the user, validated employee id and dto', async () => {
      const reassignOffice = jest
        .fn()
        .mockResolvedValue({ attendanceAccess: 'active' });
      const controller = controllerWith({ reassignOffice });
      const dto = { officeId: 'office-uuid' } as never;

      await expect(
        controller.reassignOffice(user, EMPLOYEE_ID, dto),
      ).resolves.toEqual({ attendanceAccess: 'active' });
      expect(reassignOffice).toHaveBeenCalledWith(user, EMPLOYEE_ID, dto);
    });

    it('disableEnrolment passes the user, validated employee id and query', async () => {
      const disableEnrolment = jest
        .fn()
        .mockResolvedValue({ attendanceAccess: 'none' });
      const controller = controllerWith({ disableEnrolment });
      const query = { effectiveFrom: '2026-10-01' } as never;

      await expect(
        controller.disableEnrolment(user, EMPLOYEE_ID, query),
      ).resolves.toEqual({ attendanceAccess: 'none' });
      expect(disableEnrolment).toHaveBeenCalledWith(user, EMPLOYEE_ID, query);
    });
  });

  describe('malformed employee id guard', () => {
    it.each([
      'not-a-uuid',
      '12345',
      '00000000-0000-4000-8000-0000000000e1-extra',
    ])(
      'setEnrolment rejects %p with 400 VALIDATION_ERROR before the service',
      (badId) => {
        const setEnrolment = jest.fn();
        const controller = controllerWith({ setEnrolment });

        let thrown: unknown;
        try {
          controller.setEnrolment(user, badId, {} as never);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(BadRequestException);
        expect((thrown as BadRequestException).getResponse()).toEqual({
          error_code: 'VALIDATION_ERROR',
          message: 'Invalid employee id',
        });
        expect(setEnrolment).not.toHaveBeenCalled();
      },
    );

    it('reassignOffice rejects a malformed id before the service', () => {
      const reassignOffice = jest.fn();
      const controller = controllerWith({ reassignOffice });

      expect(() =>
        controller.reassignOffice(user, 'bad-id', {} as never),
      ).toThrow(BadRequestException);
      expect(reassignOffice).not.toHaveBeenCalled();
    });

    it('disableEnrolment rejects a malformed id before the service', () => {
      const disableEnrolment = jest.fn();
      const controller = controllerWith({ disableEnrolment });

      expect(() =>
        controller.disableEnrolment(user, 'bad-id', {} as never),
      ).toThrow(BadRequestException);
      expect(disableEnrolment).not.toHaveBeenCalled();
    });
  });

  describe('route metadata', () => {
    it('is mounted at attendance/enrolments', () => {
      expect(Reflect.getMetadata(PATH_METADATA, EnrolmentsController)).toBe(
        'attendance/enrolments',
      );
    });

    it.each([
      // 0 = GET, 2 = PUT, 3 = DELETE
      ['listEnrolments', '/', 0],
      ['setEnrolment', ':employeeId', 2],
      ['reassignOffice', ':employeeId/office', 2],
      ['disableEnrolment', ':employeeId', 3],
    ])(
      '%s is wired as %s',
      (handler: keyof EnrolmentsController, path: string, method: number) => {
        const proto = EnrolmentsController.prototype[handler] as object;
        expect(Reflect.getMetadata(PATH_METADATA, proto)).toBe(path);
        expect(Reflect.getMetadata(METHOD_METADATA, proto)).toBe(method);
        expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto)).toBe(200);
      },
    );

    it.each([
      ['listEnrolments', 'attendance.read'],
      ['setEnrolment', 'attendance.manage'],
      ['reassignOffice', 'attendance.manage'],
      ['disableEnrolment', 'attendance.manage'],
    ])(
      '%s needs %s — enrolment management never opens to an employee',
      (handler: keyof EnrolmentsController, permission: Permission) => {
        expect(
          Reflect.getMetadata(
            CAN_KEY,
            EnrolmentsController.prototype[handler] as object,
          ),
        ).toEqual([permission]);
      },
    );
  });
});
