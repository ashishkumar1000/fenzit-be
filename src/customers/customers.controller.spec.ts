import 'reflect-metadata';
import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { CAN_KEY } from '../common/decorators/can.decorator';

const USER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';

function build(service: Partial<CustomersService>) {
  return new CustomersController(service as unknown as CustomersService);
}

describe('CustomersController', () => {
  it('createCustomer delegates the caller and body and requires customer.write', async () => {
    const createCustomer = jest.fn().mockResolvedValue({ id: CUSTOMER_ID });
    const controller = build({ createCustomer });
    const dto = { name: 'Asha', countryCode: '+91', phoneNumber: '9876543210' };

    await expect(
      controller.createCustomer(USER, dto as never),
    ).resolves.toEqual({ id: CUSTOMER_ID });
    expect(createCustomer).toHaveBeenCalledWith(USER, dto);
    expect(
      Reflect.getMetadata(
        CAN_KEY,
        CustomersController.prototype.createCustomer,
      ),
    ).toEqual(['customer.write']);
  });

  it('listCustomers delegates the caller and query and requires customer.read', async () => {
    const listCustomers = jest
      .fn()
      .mockResolvedValue({ data: [], nextCursor: null });
    const controller = build({ listCustomers });
    const query = { q: 'priya', limit: 20 };

    await expect(
      controller.listCustomers(USER, query as never),
    ).resolves.toEqual({ data: [], nextCursor: null });
    expect(listCustomers).toHaveBeenCalledWith(USER, query);
    expect(
      Reflect.getMetadata(CAN_KEY, CustomersController.prototype.listCustomers),
    ).toEqual(['customer.read']);
  });

  it('listPaged delegates the caller and paging query', async () => {
    const getCustomersPage = jest
      .fn()
      .mockResolvedValue({ data: [], total: 0, page: 1, pageSize: 10 });
    const controller = build({ getCustomersPage });
    const query = { page: 2, pageSize: 25, filter: 'repeat' };

    await expect(controller.listPaged(USER, query as never)).resolves.toEqual({
      data: [],
      total: 0,
      page: 1,
      pageSize: 10,
    });
    expect(getCustomersPage).toHaveBeenCalledWith(USER, query);
  });

  it('getCustomerDetail delegates the caller, id and cursor (not the whole query)', async () => {
    const getCustomerDetail = jest
      .fn()
      .mockResolvedValue({ id: CUSTOMER_ID, jobHistory: { data: [] } });
    const controller = build({ getCustomerDetail });

    await expect(
      controller.getCustomerDetail(USER, CUSTOMER_ID, {
        cursor: 'abc',
      } as never),
    ).resolves.toEqual({ id: CUSTOMER_ID, jobHistory: { data: [] } });
    expect(getCustomerDetail).toHaveBeenCalledWith(USER, CUSTOMER_ID, 'abc');
  });

  it('updateCustomer delegates the caller, id and body', async () => {
    const updateCustomer = jest.fn().mockResolvedValue({ id: CUSTOMER_ID });
    const controller = build({ updateCustomer });
    const dto = { name: 'Renamed' };

    await expect(
      controller.updateCustomer(USER, CUSTOMER_ID, dto as never),
    ).resolves.toEqual({ id: CUSTOMER_ID });
    expect(updateCustomer).toHaveBeenCalledWith(USER, CUSTOMER_ID, dto);
    expect(
      Reflect.getMetadata(
        CAN_KEY,
        CustomersController.prototype.updateCustomer,
      ),
    ).toEqual(['customer.write']);
  });
});
