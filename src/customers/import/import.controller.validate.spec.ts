import 'reflect-metadata';
import { ImportController } from './import.controller';
import { ImportValidateService } from './import-validate.service';
import { ImportCommitService } from './import-commit.service';
import { CAN_KEY } from '../../common/decorators/can.decorator';
import { Role } from '../../common/enums/role.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';

describe('ImportController.validate', () => {
  const user: RequestUser = {
    userId: 'owner-uuid',
    tenantId: 'tenant-uuid',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'jwt',
  };

  it('delegates the caller and body to ImportValidateService.validate', async () => {
    const response = { rows: [], summary: { total: 0 } };
    const validate = jest.fn().mockResolvedValue(response);
    const controller = new ImportController(
      { validate } as unknown as ImportValidateService,
      {} as ImportCommitService,
    );
    const dto = { rows: [], defaultCountryCode: '+91' };

    await expect(controller.validate(user, dto as never)).resolves.toBe(
      response,
    );
    expect(validate).toHaveBeenCalledWith(user, dto);
    expect(
      Reflect.getMetadata(CAN_KEY, ImportController.prototype.validate),
    ).toEqual(['customer.write']);
  });
});
