import { Test, type TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CompanyLogoService } from './company-logo.service';
import { CompanyService, type CompanySummary } from './company.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { StorageService } from '../storage/storage.service';
import { ErrorCode } from '../common/enums/error-code.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OWNER: RequestUser = {
  userId: '22222222-2222-4222-8222-222222222222',
  tenantId: TENANT,
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const COMPANY: CompanySummary = {
  id: TENANT,
  companyName: 'Acme Services',
  gstin: null,
  address: null,
  stateCode: 'MH',
  upiVpa: null,
  logoUrl: null,
  businessTypes: [],
};

const PNG_HEAD = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const PDF_HEAD = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);

describe('CompanyLogoService', () => {
  let service: CompanyLogoService;
  let storage: {
    getPresignedUploadUrl: jest.Mock;
    getObjectMeta: jest.Mock;
    getObjectHead: jest.Mock;
    deleteObject: jest.Mock;
    presignReadUrl: jest.Mock;
  };
  let companyService: { getCompany: jest.Mock };
  let tenantRow: { logo_key: string | null };
  let updatedRows: Array<{ id: string }>;
  let updateError: unknown;
  let tenantReadError: unknown;
  let rpc: jest.Mock;

  beforeEach(async () => {
    tenantRow = { logo_key: null };
    updatedRows = [{ id: TENANT }];
    updateError = null;
    tenantReadError = null;
    rpc = jest.fn().mockResolvedValue({ error: null });
    storage = {
      getPresignedUploadUrl: jest
        .fn()
        .mockResolvedValue('https://r2.example/put'),
      getObjectMeta: jest.fn().mockResolvedValue({
        contentLength: 1024,
        contentType: 'image/png',
      }),
      getObjectHead: jest.fn().mockResolvedValue(PNG_HEAD),
      deleteObject: jest.fn().mockResolvedValue(undefined),
      presignReadUrl: jest.fn(),
    };
    companyService = { getCompany: jest.fn().mockResolvedValue(COMPANY) };

    const admin = {
      from: jest.fn((table: string) => {
        if (table !== 'tenants') throw new Error(`unexpected table ${table}`);
        const builder: Record<string, unknown> = {};
        builder['select'] = jest.fn(() => builder);
        builder['eq'] = jest.fn(() => builder);
        builder['is'] = jest.fn(() => builder);
        builder['update'] = jest.fn(() => builder);
        builder['single'] = jest.fn(() =>
          Promise.resolve(
            tenantReadError === null
              ? { data: tenantRow, error: null }
              : { data: null, error: tenantReadError },
          ),
        );
        builder['then'] = (resolve: (value: unknown) => void) =>
          resolve({ data: updatedRows, error: updateError });
        return builder;
      }),
      rpc,
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CompanyLogoService,
        {
          provide: SupabaseClientFactory,
          useValue: { createAdmin: () => admin },
        },
        { provide: StorageService, useValue: storage },
        { provide: CompanyService, useValue: companyService },
      ],
    }).compile();
    service = module.get(CompanyLogoService);
  });

  it('asks for a presigned link inside the company’s own logo namespace', async () => {
    const ticket = await service.requestUpload(OWNER, {
      mimeType: 'image/png',
      sizeBytes: 1024,
    });

    expect(ticket.key).toMatch(
      /^logos\/11111111-1111-4111-8111-111111111111\/[0-9a-f-]{36}\.png$/,
    );
    expect(ticket.maxBytes).toBe(2 * 1024 * 1024);
    expect(storage.getPresignedUploadUrl).toHaveBeenCalledWith(
      ticket.key,
      'image/png',
      900,
    );
  });

  it('refuses another company’s key without touching storage', async () => {
    const error = await service
      .confirmUpload(
        OWNER,
        'logos/99999999-9999-4999-8999-999999999999/abc.png',
      )
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(storage.getObjectMeta).not.toHaveBeenCalled();
  });

  it('refuses an oversized object and deletes it', async () => {
    storage.getObjectMeta.mockResolvedValue({
      contentLength: 3 * 1024 * 1024,
      contentType: 'image/png',
    });
    const key = `logos/${TENANT}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.png`;

    const error = await service
      .confirmUpload(OWNER, key)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect((error as UnprocessableEntityException).getResponse()).toMatchObject(
      {
        error_code: ErrorCode.IMAGE_INVALID,
      },
    );
    expect(storage.deleteObject).toHaveBeenCalledWith(key);
  });

  it('refuses a PDF that claims to be a PNG, by its real bytes', async () => {
    storage.getObjectHead.mockResolvedValue(PDF_HEAD);
    const key = `logos/${TENANT}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.png`;

    const error = await service
      .confirmUpload(OWNER, key)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect(storage.deleteObject).toHaveBeenCalledWith(key);
  });

  it('deletes the upload and fails when the logo row cannot be read', async () => {
    tenantReadError = { message: 'db down' };
    const key = `logos/${TENANT}/abababab-abab-4bab-8bab-abababababab.png`;

    const error = await service
      .confirmUpload(OWNER, key)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    // The object must not be left behind for a row that was never written.
    expect(storage.deleteObject).toHaveBeenCalledWith(key);
  });

  it('deletes the upload and fails when the row write fails', async () => {
    updateError = { message: 'write failed' };
    const key = `logos/${TENANT}/bcbcbcbc-bcbc-4cbc-8cbc-bcbcbcbcbcbc.png`;

    const error = await service
      .confirmUpload(OWNER, key)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect(storage.deleteObject).toHaveBeenCalledWith(key);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('does not delete a good upload when the bytes cannot be read', async () => {
    // Metadata passed, so the object is there: a null head is a read failure.
    storage.getObjectHead.mockResolvedValue(null);
    const key = `logos/${TENANT}/cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd.png`;

    const error = await service
      .confirmUpload(OWNER, key)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('saves the new key, removes the old object and audits the change', async () => {
    tenantRow = {
      logo_key: `logos/${TENANT}/cccccccc-cccc-4ccc-8ccc-cccccccccccc.png`,
    };
    const key = `logos/${TENANT}/dddddddd-dddd-4ddd-8ddd-dddddddddddd.png`;

    const result = await service.confirmUpload(OWNER, key);

    expect(result).toBe(COMPANY);
    expect(storage.deleteObject).toHaveBeenCalledWith(tenantRow.logo_key);
    expect(rpc).toHaveBeenCalledWith(
      'write_audit_row',
      expect.objectContaining({ p_action: 'company.logo_update' }),
    );
  });

  it('deletes its own upload and refuses when another save won the race', async () => {
    updatedRows = [];
    const key = `logos/${TENANT}/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.png`;

    const error = await service
      .confirmUpload(OWNER, key)
      .catch((e: unknown) => e);

    // A plain 200 would show the winner's logo as if this save had stored it.
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      error_code: ErrorCode.IMAGE_UPLOAD_STALE,
    });
    expect(storage.deleteObject).toHaveBeenCalledWith(key);
    expect(companyService.getCompany).not.toHaveBeenCalled();
  });

  it('keeps a newer logo that landed while remove was in flight', async () => {
    tenantRow = {
      logo_key: `logos/${TENANT}/dededede-dede-4ede-8ede-dededededede.png`,
    };
    updatedRows = [];

    const result = await service.remove(OWNER);

    expect(result).toBe(COMPANY);
    expect(storage.deleteObject).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('clears and removes on request, and is a quiet no-op without a logo', async () => {
    tenantRow = {
      logo_key: `logos/${TENANT}/ffffffff-ffff-4fff-8fff-ffffffffffff.png`,
    };

    await service.remove(OWNER);
    expect(storage.deleteObject).toHaveBeenCalledWith(tenantRow.logo_key);
    expect(rpc).toHaveBeenCalledWith(
      'write_audit_row',
      expect.objectContaining({ p_action: 'company.logo_remove' }),
    );

    storage.deleteObject.mockClear();
    rpc.mockClear();
    tenantRow = { logo_key: null };
    await service.remove(OWNER);
    expect(storage.deleteObject).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('refuses a caller with no company', async () => {
    const error = await service
      .requestUpload(
        { ...OWNER, tenantId: null },
        { mimeType: 'image/png', sizeBytes: 10 },
      )
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
  });
});
