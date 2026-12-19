import { InternalServerErrorException } from '@nestjs/common';
import { AttachmentsService } from './attachments.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { StorageService } from '../storage/storage.service';
import type { ConfigService } from '@nestjs/config';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { AttachmentType } from './dto/upload-attachment.dto';

const TECH: RequestUser = {
  userId: 'tech-1',
  tenantId: 'tenant-uuid',
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const BASE_JOB = {
  id: 'job-uuid',
  tenant_id: 'tenant-uuid',
  technician_id: 'tech-1',
};

function jobChain(result: { data: unknown; error: unknown }) {
  const single = jest.fn().mockResolvedValue(result);
  const eq2 = jest.fn().mockReturnValue({ single });
  const eq1 = jest.fn().mockReturnValue({ eq: eq2 });
  return { select: jest.fn().mockReturnValue({ eq: eq1 }) };
}

function countChain(result: { count: number | null; error: unknown }) {
  const eq3 = jest.fn().mockResolvedValue(result);
  const eq2 = jest.fn().mockReturnValue({ eq: eq3 });
  const eq1 = jest.fn().mockReturnValue({ eq: eq2 });
  return { select: jest.fn().mockReturnValue({ eq: eq1 }) };
}

function makeService(options: {
  job?: { data: unknown; error: unknown };
  count?: { count: number | null; error: unknown };
  insert?: { error: unknown };
}) {
  const insert = jest.fn().mockResolvedValue(options.insert ?? { error: null });
  const from = jest.fn((table: string) => {
    if (table === 'jobs') {
      return jobChain(options.job ?? { data: BASE_JOB, error: null });
    }
    if (table === 'attachments') {
      return countChain(options.count ?? { count: 0, error: null });
    }
    if (table === 'attachment_uploads') {
      return { insert };
    }
    throw new Error(`unexpected table ${table}`);
  });
  const factory = {
    createAdmin: jest.fn(() => ({ from })),
  } as unknown as SupabaseClientFactory;
  const storage = {
    getPresignedUploadUrl: jest.fn().mockResolvedValue('https://r2/put'),
    getPresignedReadUrl: jest.fn().mockResolvedValue('https://r2/get'),
  };
  const config = { get: jest.fn().mockReturnValue(undefined) };
  const service = new AttachmentsService(
    factory,
    storage as unknown as StorageService,
    config as unknown as ConfigService,
  );
  return { service, from };
}

const PHOTO_DTO = {
  filename: 'photo.jpg',
  mimeType: 'image/jpeg',
  attachmentType: AttachmentType.PHOTO,
};

describe('AttachmentsService — storage/database error mapping', () => {
  it('maps a confirmed-photo count failure to 500 without presigning', async () => {
    const { service } = makeService({
      count: { count: null, error: { message: 'count failed' } },
    });
    const error = await service
      .requestUpload(TECH, 'job-uuid', PHOTO_DTO as never)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        message: 'Failed to request upload',
      },
    );
  });

  it('maps a staging-row insert failure to 500', async () => {
    const { service } = makeService({
      insert: { error: { message: 'insert failed' } },
    });
    await expect(
      service.requestUpload(TECH, 'job-uuid', PHOTO_DTO as never),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('maps a job read failure during confirm to 500 (not 404)', async () => {
    const { service } = makeService({
      job: { data: null, error: { code: '08006', message: 'db down' } },
    });
    const error = await service
      .confirmUpload(TECH, 'job-uuid', 'upload-uuid', { sizeBytes: 100 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        message: 'Failed to confirm upload',
      },
    );
  });
});
