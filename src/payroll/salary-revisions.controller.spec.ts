import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { CAN_KEY } from '../common/decorators/can.decorator';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { PayrollRevisionsController } from './salary-revisions.controller';
import { SalaryRevisionsService } from './salary-revisions.service';

// Nest route metadata keys (string literals, as in the config controller's
// spec): the route, the permission and the status are data, not shape.
const PATH_METADATA = 'path';
const METHOD_METADATA = 'method';
const HTTP_CODE_METADATA = '__httpCode__';

const owner: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-A',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

describe('PayrollRevisionsController — the report route', () => {
  const handler = PayrollRevisionsController.prototype.report;

  it('is mounted at /payroll and answers GET salary-revisions with 200', () => {
    expect(Reflect.getMetadata(PATH_METADATA, PayrollRevisionsController)).toBe(
      'payroll',
    );
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
      'salary-revisions',
    );
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(
      RequestMethod.GET,
    );
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
  });

  it('is company-admin only (payroll.config)', () => {
    // The service performs no role check of its own, so this decorator is
    // the whole authorization rule for every company's salary report.
    expect(Reflect.getMetadata(CAN_KEY, handler)).toEqual(['payroll.config']);
  });

  it('forwards the caller and the asked month untouched', async () => {
    const report = jest.fn().mockResolvedValue({ month: '2026-12', rows: [] });
    const service = { report } as unknown as SalaryRevisionsService;
    const controller = new PayrollRevisionsController(service);

    await controller.report(owner, '2026-12');

    expect(report).toHaveBeenCalledWith(owner, '2026-12');
  });
});
