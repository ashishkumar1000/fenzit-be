import { Test, type TestingModule } from '@nestjs/testing';
import {
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AvatarService } from './avatar.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { StorageService } from '../storage/storage.service';
import { ErrorCode } from '../common/enums/error-code.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { AVATAR_MAX_BYTES } from './avatar.constants';

const USER = 'user-uuid';

const OWNER: RequestUser = {
  userId: USER,
  tenantId: null,
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const PNG_HEAD = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const PDF_HEAD = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);

describe('AvatarService', () => {
  let service: AvatarService;
  let storage: {
    getPresignedUploadUrl: jest.Mock;
    getObjectMeta: jest.Mock;
    getObjectHead: jest.Mock;
    deleteObject: jest.Mock;
  };
  let ownerRow: { avatar_key: string | null };
  let writeError: unknown;
  let readError: unknown;

  beforeEach(async () => {
    ownerRow = { avatar_key: null };
    writeError = null;
    readError = null;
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
    };

    const builder: Record<string, unknown> = {};
    builder['select'] = jest.fn(() => builder);
    builder['eq'] = jest.fn(() => builder);
    builder['update'] = jest.fn(() => builder);
    builder['single'] = jest.fn(() =>
      Promise.resolve(
        readError === null
          ? { data: ownerRow, error: null }
          : { data: null, error: readError },
      ),
    );
    builder['then'] = (resolve: (value: unknown) => void) =>
      resolve({ error: writeError });

    const admin = {
      from: jest.fn((table: string) => {
        if (table !== 'users') throw new Error(`unexpected table ${table}`);
        return builder;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AvatarService,
        {
          provide: SupabaseClientFactory,
          useValue: { createAdmin: () => admin },
        },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();
    service = module.get(AvatarService);
  });

  it('keys the upload inside the caller’s own avatar namespace', async () => {
    const ticket = await service.requestUpload(OWNER, {
      mimeType: 'image/png',
      sizeBytes: 1024,
    });

    expect(ticket.key.startsWith(`avatars/${USER}/`)).toBe(true);
    expect(ticket.key.endsWith('.png')).toBe(true);
    expect(ticket.maxBytes).toBe(AVATAR_MAX_BYTES);
    expect(storage.getPresignedUploadUrl).toHaveBeenCalledWith(
      ticket.key,
      'image/png',
      expect.any(Number),
    );
  });

  it('refuses to confirm another person’s upload', async () => {
    // The prefix check is the only thing stopping one person confirming a key
    // someone else's upload-url handed out.
    const error = await service
      .confirmUpload(OWNER, 'avatars/someone-else/photo.png')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(storage.getObjectMeta).not.toHaveBeenCalled();
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('refuses an oversized photo and deletes it', async () => {
    storage.getObjectMeta.mockResolvedValue({
      contentLength: AVATAR_MAX_BYTES + 1,
      contentType: 'image/png',
    });
    const key = `avatars/${USER}/big.png`;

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

  it('refuses a file whose bytes are not the type it claims and deletes it', async () => {
    storage.getObjectHead.mockResolvedValue(PDF_HEAD);
    const key = `avatars/${USER}/sneaky.png`;

    const error = await service
      .confirmUpload(OWNER, key)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect(storage.deleteObject).toHaveBeenCalledWith(key);
  });

  it('saves the new key and removes the old photo', async () => {
    ownerRow = { avatar_key: `avatars/${USER}/old.jpg` };
    const key = `avatars/${USER}/new.png`;

    await service.confirmUpload(OWNER, key);

    expect(storage.deleteObject).toHaveBeenCalledWith(ownerRow.avatar_key);
  });

  it('deletes the upload when the owner row cannot be read', async () => {
    readError = { message: 'db down' };
    const key = `avatars/${USER}/photo.png`;

    const error = await service
      .confirmUpload(OWNER, key)
      .catch((e: unknown) => e);

    expect(error).toBeDefined();
    expect(storage.deleteObject).toHaveBeenCalledWith(key);
  });

  it('deletes the upload when the key cannot be saved', async () => {
    writeError = { message: 'write failed' };
    const key = `avatars/${USER}/photo.png`;

    const error = await service
      .confirmUpload(OWNER, key)
      .catch((e: unknown) => e);

    expect(error).toBeDefined();
    expect(storage.deleteObject).toHaveBeenCalledWith(key);
  });

  it('does not delete a good upload when the bytes cannot be read', async () => {
    storage.getObjectHead.mockResolvedValue(null);
    const key = `avatars/${USER}/photo.png`;

    const error = await service
      .confirmUpload(OWNER, key)
      .catch((e: unknown) => e);

    expect(error).toBeDefined();
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });
});
