import { InternalServerErrorException, Logger } from '@nestjs/common';
import { CompanyLogoService } from './company-logo.service';
import { CompanyService, type CompanySummary } from './company.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { StorageService } from '../storage/storage.service';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OWNER: RequestUser = {
  userId: 'owner-uuid',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const COMPANY: CompanySummary = {
  id: TENANT,
  companyName: 'Acme',
  gstin: null,
  address: null,
  stateCode: 'MH',
  upiVpa: null,
  logoUrl: null,
  businessTypes: [],
};

type Config = {
  read?: { data: unknown; error: unknown };
  write?: { data: unknown; error: unknown };
  rpc?: unknown;
};

function makeService(config: Config = {}) {
  const deleteObject = jest.fn().mockResolvedValue(undefined);
  const storage = {
    deleteObject,
    getPresignedUploadUrl: jest.fn(),
    getObjectMeta: jest.fn(),
    getObjectHead: jest.fn(),
  };
  const admin = {
    from: jest.fn((table: string) => {
      if (table !== 'tenants') throw new Error(`unexpected table ${table}`);
      const single = jest.fn(() =>
        Promise.resolve(
          config.read ?? {
            data: { logo_key: 'logos/old.png' },
            error: null,
          },
        ),
      );
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'update', 'is']) {
        chain[m] = jest.fn(() => chain);
      }
      chain['single'] = single;
      chain['then'] = (resolve: (v: unknown) => void) =>
        resolve(config.write ?? { data: [{ id: TENANT }], error: null });
      return chain;
    }),
    rpc: jest.fn(() => Promise.resolve(config.rpc ?? { error: null })),
  };
  const factory = { createAdmin: jest.fn(() => admin) };
  const companyService = {
    getCompany: jest.fn().mockResolvedValue(COMPANY),
  };
  const service = new CompanyLogoService(
    factory as unknown as SupabaseClientFactory,
    storage as unknown as StorageService,
    companyService as unknown as CompanyService,
  );
  return { service, deleteObject, admin };
}

describe('CompanyLogoService — remove failures and best-effort audit', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('remove maps an unreadable logo row to 500 without touching storage', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { service, deleteObject } = makeService({
      read: { data: null, error: { message: 'db down' } },
    });

    await expect(service.remove(OWNER)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    expect(deleteObject).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });

  it('remove maps a failed conditional clear to 500 and keeps the logo', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { service, deleteObject } = makeService({
      write: { data: null, error: { message: 'write failed' } },
    });

    await expect(service.remove(OWNER)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    expect(deleteObject).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });

  it('remove still succeeds when the audit RPC reports an error', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { service } = makeService({
      rpc: { error: { message: 'audit down' } },
    });

    await expect(service.remove(OWNER)).resolves.toBe(COMPANY);
    expect(error).toHaveBeenCalled();
  });

  it('remove still succeeds when the audit RPC throws', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const { service } = makeService({
      rpc: Promise.reject(new Error('audit exploded')),
    });

    await expect(service.remove(OWNER)).resolves.toBe(COMPANY);
    expect(error).toHaveBeenCalled();
  });
});
