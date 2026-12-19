import {
  InternalServerErrorException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { CompanyService } from './company.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { StorageService } from '../storage/storage.service';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  listActiveBusinessTypes,
  loadTenantBusinessTypes,
} from './business-types.repo';

const TENANT = '22222222-2222-4222-8222-222222222222';
const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const TENANT_ROW = {
  id: TENANT,
  company_name: 'Acme',
  gstin: null,
  address: null,
  state_code: 'MH',
  upi_vpa: null,
  logo_key: null,
};

type Failures = {
  catalog?: unknown;
  upsert?: unknown;
  remove?: unknown;
};

function makeService(
  catalogRows: Array<{ id: string; code: string }> = [
    { id: 'bt-1', code: 'ac_hvac' },
  ],
  failures: Failures = {},
) {
  const upserts: unknown[] = [];
  const deletes: Array<{ method: string; args: unknown[] }> = [];
  const admin = {
    from: jest.fn((table: string) => {
      if (table === 'business_types') {
        const builder: Record<string, unknown> = {};
        for (const m of ['select', 'in', 'eq']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['returns'] = jest.fn(() =>
          Promise.resolve({
            data: catalogRows,
            error: failures.catalog ?? null,
          }),
        );
        return builder;
      }
      if (table === 'tenant_business_types') {
        const deleteBuilder: Record<string, unknown> = {};
        deleteBuilder['eq'] = jest.fn((...args: unknown[]) => {
          deletes.push({ method: 'eq', args });
          return deleteBuilder;
        });
        deleteBuilder['not'] = jest.fn((...args: unknown[]) => {
          deletes.push({ method: 'not', args });
          return deleteBuilder;
        });
        deleteBuilder['then'] = (resolve: (v: unknown) => void) =>
          resolve({ error: failures.remove ?? null });

        const builder: Record<string, unknown> = {};
        for (const m of ['select', 'eq', 'order', 'not']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['delete'] = jest.fn(() => {
          deletes.push({ method: 'delete', args: [] });
          return deleteBuilder;
        });
        builder['upsert'] = jest.fn((rows: unknown) => {
          upserts.push(rows);
          return Promise.resolve({ error: failures.upsert ?? null });
        });
        builder['returns'] = jest.fn(() =>
          Promise.resolve({ data: [], error: null }),
        );
        builder['then'] = (resolve: (v: unknown) => void) =>
          resolve({ data: [], error: null });
        return builder;
      }
      if (table === 'tenants') {
        const builder: Record<string, unknown> = {};
        for (const m of ['select', 'eq', 'update', 'single']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['single'] = jest.fn(() =>
          Promise.resolve({ data: TENANT_ROW, error: null }),
        );
        builder['then'] = (resolve: (v: unknown) => void) =>
          resolve({ error: null });
        return builder;
      }
      throw new Error(`unexpected table ${table}`);
    }),
    rpc: jest.fn().mockResolvedValue({ error: null }),
  };
  const factory = { createAdmin: jest.fn(() => admin) };
  const service = new CompanyService(
    factory as unknown as SupabaseClientFactory,
    { presignReadUrl: jest.fn() } as unknown as StorageService,
  );
  return { service, admin, upserts, deletes };
}

describe('CompanyService — business types replacement', () => {
  it('upserts the chosen types then removes every other type', async () => {
    const { service, upserts, deletes } = makeService();
    await expect(
      service.updateCompany(OWNER, { businessTypeCodes: ['ac_hvac'] }),
    ).resolves.toMatchObject({ companyName: 'Acme' });
    expect(upserts).toEqual([
      [{ tenant_id: TENANT, business_type_id: 'bt-1' }],
    ]);
    expect(deletes).toEqual([
      { method: 'delete', args: [] },
      { method: 'eq', args: ['tenant_id', TENANT] },
      { method: 'not', args: ['business_type_id', 'in', '(bt-1)'] },
    ]);
  });

  it('clearing to an empty list deletes every tenant type without an upsert', async () => {
    // The DTO refuses [], but the service contract must still hold for [].
    const { service, upserts, deletes, admin } = makeService([]);
    await service.updateCompany(OWNER, { businessTypeCodes: [] });
    expect(upserts).toEqual([]);
    expect(admin.from).toHaveBeenCalledWith('tenant_business_types');
    expect(deletes).toEqual([
      { method: 'delete', args: [] },
      { method: 'eq', args: ['tenant_id', TENANT] },
    ]);
  });

  it('refuses an unknown or inactive business type with 422 before any write', async () => {
    const { service, upserts, admin } = makeService([]);
    const error = await service
      .updateCompany(OWNER, { businessTypeCodes: ['ac_hvac'] })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect((error as UnprocessableEntityException).getResponse()).toMatchObject(
      { error_code: ErrorCode.VALIDATION_ERROR },
    );
    expect(upserts).toEqual([]);
    expect(admin.from).not.toHaveBeenCalledWith('tenants');
  });

  it('maps a catalog read error to 500', async () => {
    const { service } = makeService([], { catalog: new Error('db down') });
    await expect(
      service.updateCompany(OWNER, { businessTypeCodes: ['ac_hvac'] }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('maps an upsert error to 500 and does not delete existing links', async () => {
    const { service, deletes } = makeService(undefined, {
      upsert: new Error('nope'),
    });
    await expect(
      service.updateCompany(OWNER, { businessTypeCodes: ['ac_hvac'] }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(deletes).toEqual([]);
  });

  it('maps a delete error to 500', async () => {
    const { service } = makeService(undefined, { remove: new Error('nope') });
    await expect(
      service.updateCompany(OWNER, { businessTypeCodes: ['ac_hvac'] }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('maps a tenants update error to 500', async () => {
    const { service } = makeService();
    (
      service as unknown as { supabaseClientFactory: unknown }
    ).supabaseClientFactory = {
      createAdmin: () => ({
        from: () => {
          const builder: Record<string, unknown> = {};
          for (const m of ['select', 'eq', 'update', 'single']) {
            builder[m] = jest.fn(() => builder);
          }
          builder['then'] = (resolve: (v: unknown) => void) =>
            resolve({ error: new Error('write failed') });
          return builder;
        },
      }),
    };
    await expect(
      service.updateCompany(OWNER, { companyName: 'New' }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

describe('business-types.repo', () => {
  const admin = (result: { data: unknown; error: unknown }) => {
    const builder: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'order']) {
      builder[m] = jest.fn(() => builder);
    }
    builder['returns'] = jest.fn(() => Promise.resolve(result));
    builder['then'] = (resolve: (v: unknown) => void) => resolve(result);
    return {
      from: jest.fn(() => builder),
      builder,
    } as unknown as SupabaseClient;
  };

  it('listActiveBusinessTypes returns active rows in display order', async () => {
    const client = admin({
      data: [{ code: 'ac_hvac', label: 'AC & HVAC' }],
      error: null,
    });
    await expect(listActiveBusinessTypes(client)).resolves.toEqual([
      { code: 'ac_hvac', label: 'AC & HVAC' },
    ]);
  });

  it('listActiveBusinessTypes throws on a read error', async () => {
    const client = admin({ data: null, error: new Error('db down') });
    await expect(listActiveBusinessTypes(client)).rejects.toThrow('db down');
  });

  it('loadTenantBusinessTypes handles object, array and null embeds, sorted', async () => {
    const client = admin({
      data: [
        {
          business_types: {
            id: '2',
            code: 'plumb',
            label: 'Plumbing',
            sort_order: 2,
          },
        },
        {
          business_types: [
            { id: '1', code: 'ac_hvac', label: 'AC & HVAC', sort_order: 1 },
          ],
        },
        { business_types: null },
      ],
      error: null,
    });

    await expect(loadTenantBusinessTypes(client, TENANT)).resolves.toEqual([
      { code: 'ac_hvac', label: 'AC & HVAC' },
      { code: 'plumb', label: 'Plumbing' },
    ]);
  });

  it('loadTenantBusinessTypes returns an empty list for a missing data payload', async () => {
    const client = admin({ data: null, error: null });
    await expect(loadTenantBusinessTypes(client, TENANT)).resolves.toEqual([]);
  });

  it('loadTenantBusinessTypes throws on a read error', async () => {
    const client = admin({ data: null, error: new Error('db down') });
    await expect(loadTenantBusinessTypes(client, TENANT)).rejects.toThrow(
      'db down',
    );
  });
});
