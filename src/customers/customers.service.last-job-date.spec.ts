import { CustomersService } from './customers.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';

const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const CUSTOMER_ROW = {
  id: 'customer-uuid',
  name: 'Priya Sharma',
  customer_code: 'CST-007',
  country_code: '+91',
  phone_number: '9876543210',
  address: null,
  city: null,
  formatted_address: null,
  pincode: null,
  latitude: null,
  longitude: null,
  place_id: null,
  address_details: null,
  created_at: '2026-09-01T00:00:00Z',
};

function makeService(jobRows: Array<Record<string, unknown>>) {
  const from = jest.fn((table: string) => {
    if (table === 'customers') {
      const result = { data: [CUSTOMER_ROW], error: null };
      const node: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'or', 'order', 'limit']) {
        node[method] = jest.fn(() => node);
      }
      node['then'] = (
        resolve: (v: unknown) => void,
        reject?: (e: unknown) => void,
      ) => Promise.resolve(result).then(resolve, reject);
      return node;
    }
    if (table === 'jobs') {
      const result = { data: jobRows, error: null };
      const node: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'in']) {
        node[method] = jest.fn(() => node);
      }
      node['then'] = (
        resolve: (v: unknown) => void,
        reject?: (e: unknown) => void,
      ) => Promise.resolve(result).then(resolve, reject);
      return node;
    }
    throw new Error(`unexpected table ${table}`);
  });
  const factory = {
    createAdmin: jest.fn(() => ({ from })),
  } as unknown as SupabaseClientFactory;
  return new CustomersService(factory);
}

describe('CustomersService.listCustomers — lastJobDate keeps the newest job', () => {
  it('keeps the newest scheduled_start when job rows arrive newest first', async () => {
    const service = makeService([
      { customer_id: 'customer-uuid', scheduled_start: '2026-10-05T10:00:00Z' },
      { customer_id: 'customer-uuid', scheduled_start: '2026-10-01T10:00:00Z' },
    ]);

    const page = await service.listCustomers(OWNER, {});

    expect(page.data).toHaveLength(1);
    expect(page.data[0].jobCount).toBe(2);
    expect(page.data[0].lastJobDate).toBe('2026-10-05T10:00:00Z');
  });

  it('updates lastJobDate to the newest when job rows arrive oldest first', async () => {
    const service = makeService([
      { customer_id: 'customer-uuid', scheduled_start: '2026-10-01T10:00:00Z' },
      { customer_id: 'customer-uuid', scheduled_start: '2026-10-05T10:00:00Z' },
    ]);

    const page = await service.listCustomers(OWNER, {});

    expect(page.data[0].jobCount).toBe(2);
    expect(page.data[0].lastJobDate).toBe('2026-10-05T10:00:00Z');
  });
});
