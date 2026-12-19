import {
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { CompanyService } from './company.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { StorageService } from '../storage/storage.service';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';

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
  company_name: 'Wallah Book',
  gstin: '27AAAAA0000A1Z5',
  address: null,
  state_code: 'MH',
  upi_vpa: null,
  logo_key: 'logos/tenant/logo.png',
};

type Config = {
  tenant?: { data: unknown; error: unknown };
  updateError?: unknown;
  types?: { data: unknown; error: unknown };
  rpc?: jest.Mock;
};

function makeService(config: Config = {}) {
  const updates: Record<string, unknown>[] = [];
  const rpc = config.rpc ?? jest.fn().mockResolvedValue({ error: null });
  const admin = {
    from: jest.fn((table: string) => {
      if (table === 'tenants') {
        const builder: Record<string, unknown> = {};
        for (const m of ['select', 'eq', 'update', 'is']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['update'] = jest.fn((payload: Record<string, unknown>) => {
          updates.push(payload);
          return builder;
        });
        builder['single'] = jest.fn(() =>
          Promise.resolve(config.tenant ?? { data: TENANT_ROW, error: null }),
        );
        builder['then'] = (resolve: (v: unknown) => void) =>
          resolve({ error: config.updateError ?? null });
        return builder;
      }
      if (table === 'tenant_business_types') {
        const builder: Record<string, unknown> = {};
        for (const m of ['select', 'eq', 'is', 'order']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['returns'] = jest.fn(() =>
          Promise.resolve(config.types ?? { data: [], error: null }),
        );
        builder['then'] = (resolve: (v: unknown) => void) =>
          resolve({ data: config.types?.data ?? [], error: null });
        return builder;
      }
      if (table === 'business_types') {
        const builder: Record<string, unknown> = {};
        for (const m of ['select', 'eq', 'order', 'returns']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['then'] = (resolve: (v: unknown) => void) =>
          resolve({ data: [], error: null });
        return builder;
      }
      throw new Error(`unexpected table ${table}`);
    }),
    rpc,
  };
  const storage = { presignReadUrl: jest.fn() };
  const factory = { createAdmin: jest.fn(() => admin) };
  const service = new CompanyService(
    factory as unknown as SupabaseClientFactory,
    storage as unknown as StorageService,
  );
  return { service, storage, admin, updates, rpc };
}

describe('CompanyService — error and logo paths', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('signs a stored logo key into the company summary', async () => {
    const { service, storage, admin } = makeService();
    storage.presignReadUrl.mockResolvedValue('https://r2/signed');

    const company = await service.getCompany(admin as never, TENANT);

    expect(company.logoUrl).toBe('https://r2/signed');
    expect(storage.presignReadUrl).toHaveBeenCalledWith(
      'logos/tenant/logo.png',
      3600,
    );
  });

  it('turns a logo signing failure into a null logo, not a failed company read', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { service, storage, admin } = makeService();
    storage.presignReadUrl.mockRejectedValue(new Error('r2 down'));

    const company = await service.getCompany(admin as never, TENANT);

    expect(company.logoUrl).toBeNull();
    expect(company.companyName).toBe('Wallah Book');
    expect(warn).toHaveBeenCalled();
  });

  it('returns the active business type catalog', async () => {
    const { service, admin } = makeService();
    await expect(service.listBusinessTypes()).resolves.toEqual({
      businessTypes: [],
    });
    expect(admin.from).toHaveBeenCalledWith('business_types');
  });

  it('maps a business type catalog failure to 500', async () => {
    const { service } = makeService();
    const admin = {
      from: jest.fn(() => {
        const builder: Record<string, unknown> = {};
        for (const m of ['select', 'eq', 'order', 'returns']) {
          builder[m] = jest.fn(() => builder);
        }
        builder['then'] = (resolve: (v: unknown) => void) =>
          resolve({ data: null, error: new Error('db down') });
        return builder;
      }),
    };
    (
      service as unknown as { supabaseClientFactory: unknown }
    ).supabaseClientFactory = { createAdmin: () => admin };

    await expect(service.listBusinessTypes()).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });

  it('includes gstin in the single update and audit when present', async () => {
    const { service, updates, rpc } = makeService();
    await service.updateCompany(OWNER, { gstin: '27AAAAA0000A1Z5' });

    expect(updates[0]).toMatchObject({ gstin: '27AAAAA0000A1Z5' });
    expect(rpc).toHaveBeenCalledWith(
      'write_audit_row',
      expect.objectContaining({
        p_details: { changed_fields: ['gstin'] },
      }),
    );
  });

  it('maps a tenant update failure to 500', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { service } = makeService({ updateError: new Error('write failed') });

    await expect(
      service.updateCompany(OWNER, { companyName: 'New Name' }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(error).toHaveBeenCalled();
  });

  it('logs but ignores an audit RPC returning an error (the save still answers)', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { service } = makeService({
      rpc: jest.fn().mockResolvedValue({ error: { message: 'audit down' } }),
    });

    await expect(
      service.updateCompany(OWNER, { companyName: 'New Name' }),
    ).resolves.toMatchObject({ companyName: 'Wallah Book' });
    expect(error).toHaveBeenCalled();
  });

  it('logs but ignores an audit RPC that throws', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { service } = makeService({
      rpc: jest.fn().mockRejectedValue(new Error('audit exploded')),
    });

    await expect(
      service.updateCompany(OWNER, { companyName: 'New Name' }),
    ).resolves.toMatchObject({ companyName: 'Wallah Book' });
    expect(error).toHaveBeenCalled();
  });

  it('refuses a caller with no company before any DB access', async () => {
    const { service, admin } = makeService();
    await expect(
      service.updateCompany({ ...OWNER, tenantId: null }, { gstin: null }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(admin.from).not.toHaveBeenCalled();
  });
});
