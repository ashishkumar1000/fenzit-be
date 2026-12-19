import { CAN_KEY } from '../common/decorators/can.decorator';
import { ANY_MEMBER_KEY } from '../common/decorators/any-member.decorator';
import {
  BusinessTypesController,
  CompanyController,
} from './company.controller';

/**
 * The permission each handler needs. A route that loses its @Can would open
 * the company's own details — or its logo — to every signed-in person, so the
 * table is the requirement, not the decorators.
 */
const REQUIRED: Record<string, string[]> = {
  updateCompany: ['company.manage'],
  requestLogoUpload: ['company.manage'],
  confirmLogo: ['company.manage'],
  removeLogo: ['company.manage'],
};

/** Both controllers in this file, by handler name. */
function handlerNamed(name: string): object {
  const own = (
    CompanyController.prototype as unknown as Record<string, object>
  )[name];
  if (own !== undefined) return own;
  return (
    BusinessTypesController.prototype as unknown as Record<string, object>
  )[name];
}

/**
 * Deliberately open to every signed-in person: the catalog of business types
 * is not company data, and the Profile card shows it to the owner who picks
 * from it. Listed here so a new route cannot quietly join it.
 */
const ANY_MEMBER_ROUTES = ['listBusinessTypes'];

describe('CompanyController', () => {
  const handlers = [
    ...Object.getOwnPropertyNames(CompanyController.prototype),
    ...Object.getOwnPropertyNames(BusinessTypesController.prototype),
  ].filter((name) => name !== 'constructor');

  it('lists the handlers this spec knows, so a new route cannot skip the table', () => {
    expect(handlers.sort()).toEqual(
      [...Object.keys(REQUIRED), ...ANY_MEMBER_ROUTES].sort(),
    );
  });

  it.each(Object.entries(REQUIRED))(
    '%s needs exactly the permission the requirement names',
    (name, permissions) => {
      const handler = handlerNamed(name);
      expect(Reflect.getMetadata(CAN_KEY, handler)).toEqual(permissions);
    },
  );

  it.each(ANY_MEMBER_ROUTES)(
    '%s stays open to every member, as intended',
    (name) => {
      const handler = handlerNamed(name);
      expect(Reflect.getMetadata(ANY_MEMBER_KEY, handler)).toBeDefined();
      expect(Reflect.getMetadata(CAN_KEY, handler)).toBeUndefined();
    },
  );

  it.each(Object.keys(REQUIRED))(
    '%s is never open to every signed-in person',
    (name) => {
      const handler = handlerNamed(name);
      expect(Reflect.getMetadata(ANY_MEMBER_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(CAN_KEY, handler)).toBeDefined();
    },
  );
});

describe('CompanyController — handler delegation', () => {
  const user = {
    userId: 'owner-uuid',
    tenantId: 'tenant-uuid',
  } as never;

  function build() {
    const companyService = {
      updateCompany: jest.fn().mockResolvedValue({ companyName: 'Acme' }),
      listBusinessTypes: jest.fn().mockResolvedValue({ businessTypes: [] }),
    };
    const companyLogoService = {
      requestUpload: jest.fn().mockResolvedValue({ uploadUrl: 'u' }),
      confirmUpload: jest.fn().mockResolvedValue({ companyName: 'Acme' }),
      remove: jest.fn().mockResolvedValue({ companyName: 'Acme' }),
    };
    return {
      controller: new CompanyController(
        companyService as never,
        companyLogoService as never,
      ),
      businessTypes: new BusinessTypesController(companyService as never),
      companyService,
      companyLogoService,
    };
  }

  it('updateCompany delegates the caller and dto', async () => {
    const { controller, companyService } = build();
    const dto = { companyName: 'Acme' };
    await controller.updateCompany(user, dto as never);
    expect(companyService.updateCompany).toHaveBeenCalledWith(user, dto);
  });

  it('requestLogoUpload delegates the caller and dto', async () => {
    const { controller, companyLogoService } = build();
    const dto = { mimeType: 'image/png', sizeBytes: 10 };
    await controller.requestLogoUpload(user, dto as never);
    expect(companyLogoService.requestUpload).toHaveBeenCalledWith(user, dto);
  });

  it('confirmLogo delegates the caller and the uploaded key', async () => {
    const { controller, companyLogoService } = build();
    await controller.confirmLogo(user, { key: 'logos/t/a.png' } as never);
    expect(companyLogoService.confirmUpload).toHaveBeenCalledWith(
      user,
      'logos/t/a.png',
    );
  });

  it('removeLogo delegates the caller', async () => {
    const { controller, companyLogoService } = build();
    await controller.removeLogo(user);
    expect(companyLogoService.remove).toHaveBeenCalledWith(user);
  });

  it('listBusinessTypes delegates to the company service', async () => {
    const { businessTypes, companyService } = build();
    await expect(businessTypes.listBusinessTypes()).resolves.toEqual({
      businessTypes: [],
    });
    expect(companyService.listBusinessTypes).toHaveBeenCalledWith();
  });
});
