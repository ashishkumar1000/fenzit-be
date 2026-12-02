import { Test, type TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CompanyService } from './company.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { StorageService } from '../storage/storage.service';
import { ErrorCode } from '../common/enums/error-code.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';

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
  address: '12 MG Road',
  state_code: 'MH',
  upi_vpa: 'wallah@okhdfcbank',
  logo_key: null,
};

describe('CompanyService.updateCompany', () => {
  let service: CompanyService;
  let updates: Array<Record<string, unknown>>;
  let updateError: unknown;
  let rpc: jest.Mock;
  let typeRows: Array<Record<string, unknown>>;

  beforeEach(async () => {
    updates = [];
    updateError = null;
    typeRows = [];
    rpc = jest.fn().mockResolvedValue({ error: null });

    const admin = {
      from: jest.fn((table: string) => {
        if (table === 'tenant_business_types') {
          const builder: Record<string, unknown> = {};
          builder['select'] = jest.fn(() => builder);
          builder['eq'] = jest.fn(() => builder);
          builder['is'] = jest.fn(() => builder);
          builder['order'] = jest.fn(() => builder);
          builder['returns'] = jest.fn(() =>
            Promise.resolve({ data: typeRows, error: null }),
          );
          builder['then'] = (resolve: (value: unknown) => void) =>
            resolve({ data: typeRows, error: null });
          return builder;
        }
        if (table !== 'tenants') throw new Error(`unexpected table ${table}`);
        const builder: Record<string, unknown> = {};
        builder['select'] = jest.fn(() => builder);
        builder['eq'] = jest.fn(() => builder);
        builder['single'] = jest.fn(() =>
          Promise.resolve({ data: TENANT_ROW, error: null }),
        );
        builder['update'] = jest.fn((payload: Record<string, unknown>) => {
          updates.push(payload);
          return builder;
        });
        builder['insert'] = jest.fn(() => builder);
        builder['delete'] = jest.fn(() => builder);
        builder['in'] = jest.fn(() => builder);
        builder['then'] = (resolve: (value: unknown) => void) =>
          resolve({ error: updateError });
        return builder;
      }),
      rpc,
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CompanyService,
        {
          provide: SupabaseClientFactory,
          useValue: { createAdmin: () => admin },
        },
        {
          provide: StorageService,
          useValue: {
            presignReadUrl: jest.fn().mockResolvedValue('https://signed/logo'),
          },
        },
      ],
    }).compile();
    service = module.get(CompanyService);
  });

  it('writes every present company field in one row update and audits the names', async () => {
    const result = await service.updateCompany(OWNER, {
      companyName: 'Wallah Books',
      address: '9 Park Street',
      upiVpa: 'wallah@okaxis',
    });

    expect(result.companyName).toBe('Wallah Book');
    // One write for all three columns, not one per field.
    const rowUpdates = updates.filter((payload) => 'company_name' in payload);
    expect(rowUpdates).toHaveLength(1);
    expect(rowUpdates[0]).toMatchObject({
      company_name: 'Wallah Books',
      address: '9 Park Street',
      upi_vpa: 'wallah@okaxis',
    });
    expect(rpc).toHaveBeenCalledWith(
      'write_audit_row',
      expect.objectContaining({
        p_action: 'company.details_update',
        p_tenant_id: TENANT,
        p_details: {
          changed_fields: ['company_name', 'address', 'upi_vpa'],
        },
      }),
    );
  });

  it('clears an address sent as null and never clears the name', async () => {
    await service.updateCompany(OWNER, { address: null, upiVpa: null });

    const rowUpdate = updates.find((payload) => 'address' in payload)!;
    expect(rowUpdate['address']).toBeNull();
    expect(rowUpdate['upi_vpa']).toBeNull();
    expect('company_name' in rowUpdate).toBe(false);
  });

  it('refuses a blank company name without writing anything', async () => {
    const error = await service
      .updateCompany(OWNER, { companyName: '   ' })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect((error as UnprocessableEntityException).getResponse()).toMatchObject(
      {
        error_code: ErrorCode.VALIDATION_ERROR,
      },
    );
    expect(updates).toHaveLength(0);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('refuses a caller with no company', async () => {
    const error = await service
      .updateCompany({ ...OWNER, tenantId: null }, { companyName: 'Acme' })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect(updates).toHaveLength(0);
  });
});
