import {
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { StorageService } from '../../storage/storage.service';
import { ErrorCode } from '../enums/error-code.enum';
import {
  IMAGE_MAX_BYTES,
  confirmImageUpload,
  imageRefusal,
  sniffImage,
} from './image-upload';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

function stubStorage() {
  const storage = {
    deleteObject: jest.fn().mockResolvedValue(undefined),
    getObjectMeta: jest.fn(),
    getObjectHead: jest.fn(),
  };
  return storage;
}

const asStorage = (storage: ReturnType<typeof stubStorage>) =>
  storage as unknown as StorageService;

describe('sniffImage', () => {
  it('recognises PNG and JPEG magic bytes', () => {
    expect(sniffImage(PNG)).toBe('png');
    expect(sniffImage(Buffer.concat([PNG, Buffer.from('extra')]))).toBe('png');
    expect(sniffImage(JPEG)).toBe('jpg');
  });

  it('returns null for short, empty or mismatched bytes', () => {
    expect(sniffImage(new Uint8Array(0))).toBeNull();
    expect(sniffImage(PNG.subarray(0, 7))).toBeNull();
    expect(sniffImage(JPEG.subarray(0, 2))).toBeNull();
    expect(
      sniffImage(Buffer.from([0x89, 0x50, 0x00, 0, 0, 0, 0, 0])),
    ).toBeNull();
    expect(sniffImage(Buffer.from('GIF89a....'))).toBeNull();
  });
});

describe('confirmImageUpload', () => {
  const key = 'avatars/u-1/photo.png';

  it('refuses a key outside the caller namespace without touching storage', async () => {
    const storage = stubStorage();
    const error = await confirmImageUpload(asStorage(storage), {
      key: 'avatars/u-2/photo.png',
      keyPrefix: 'avatars/u-1/',
      label: 'Photo',
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toMatchObject({
      error_code: ErrorCode.FORBIDDEN,
    });
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it.each([
    ['avatars/u-1/photo', 'Photo'],
    ['avatars/u-1/photo.gif', 'Photo'],
    ['logos/t-1/logo.PNG', 'Logo'],
  ])(
    'deletes and refuses %s with an unsupported extension',
    async (badKey, label) => {
      const storage = stubStorage();
      const error = await confirmImageUpload(asStorage(storage), {
        key: badKey,
        keyPrefix: badKey.startsWith('logos/') ? 'logos/t-1/' : 'avatars/u-1/',
        label: label as 'Photo' | 'Logo',
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(UnprocessableEntityException);
      expect((error as UnprocessableEntityException).getResponse()).toEqual({
        error_code: ErrorCode.IMAGE_INVALID,
        message: `${label} must be a PNG or JPG, 2 MB or smaller`,
      });
      expect(storage.deleteObject).toHaveBeenCalledWith(badKey);
    },
  );

  it('answers 404 when the object metadata is missing, without deleting', async () => {
    const storage = stubStorage();
    storage.getObjectMeta.mockResolvedValue(null);

    const error = await confirmImageUpload(asStorage(storage), {
      key,
      keyPrefix: 'avatars/u-1/',
      label: 'Photo',
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toMatchObject({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'Photo not found. Upload it first.',
    });
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it.each([
    [{ contentLength: 0, contentType: 'image/png' }],
    [{ contentLength: IMAGE_MAX_BYTES + 1, contentType: 'image/png' }],
    [{ contentLength: 100, contentType: 'image/jpeg' }],
  ])('deletes an upload with bad size/type metadata %j', async (meta) => {
    const storage = stubStorage();
    storage.getObjectMeta.mockResolvedValue(meta);

    await expect(
      confirmImageUpload(asStorage(storage), {
        key,
        keyPrefix: 'avatars/u-1/',
        label: 'Photo',
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect(storage.deleteObject).toHaveBeenCalledWith(key);
  });

  it('returns 500 without deleting when the head bytes cannot be read', async () => {
    const storage = stubStorage();
    storage.getObjectMeta.mockResolvedValue({
      contentLength: 100,
      contentType: 'image/jpeg',
    });
    storage.getObjectHead.mockResolvedValue(null);

    const error = await confirmImageUpload(asStorage(storage), {
      key: 'logos/t-1/logo.jpg',
      keyPrefix: 'logos/t-1/',
      label: 'Logo',
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Could not check the logo. Try again.',
      },
    );
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it.each([
    ['avatars/u-1/photo.png', 'image/png', key, 'avatars/u-1/'],
    [
      'avatars/u-1/photo.jpg',
      'image/jpeg',
      'avatars/u-1/photo.jpg',
      'avatars/u-1/',
    ],
  ])(
    'deletes %s when the magic bytes disagree with the extension',
    async (_k, type, uploadKey, prefix) => {
      const storage = stubStorage();
      storage.getObjectMeta.mockResolvedValue({
        contentLength: 100,
        contentType: type,
      });
      storage.getObjectHead.mockResolvedValue(
        type === 'image/png' ? JPEG : PNG,
      );

      await expect(
        confirmImageUpload(asStorage(storage), {
          key: uploadKey,
          keyPrefix: prefix,
          label: 'Photo',
        }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(storage.deleteObject).toHaveBeenCalledWith(uploadKey);
    },
  );

  it('accepts a valid PNG using the metadata size boundary and reads 12 head bytes', async () => {
    const storage = stubStorage();
    storage.getObjectMeta.mockResolvedValue({
      contentLength: IMAGE_MAX_BYTES,
      contentType: 'image/png',
    });
    storage.getObjectHead.mockResolvedValue(PNG);

    await expect(
      confirmImageUpload(asStorage(storage), {
        key,
        keyPrefix: 'avatars/u-1/',
        label: 'Photo',
      }),
    ).resolves.toBeUndefined();
    expect(storage.getObjectHead).toHaveBeenCalledWith(key, 12);
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it('accepts a valid JPEG logo', async () => {
    const storage = stubStorage();
    storage.getObjectMeta.mockResolvedValue({
      contentLength: 1,
      contentType: 'image/jpeg',
    });
    storage.getObjectHead.mockResolvedValue(JPEG);

    await expect(
      confirmImageUpload(asStorage(storage), {
        key: 'logos/t-1/logo.jpg',
        keyPrefix: 'logos/t-1/',
        label: 'Logo',
      }),
    ).resolves.toBeUndefined();
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });
});

describe('imageRefusal', () => {
  it('builds the shared 422 for a label', () => {
    const error = imageRefusal('Logo');
    expect(error).toBeInstanceOf(UnprocessableEntityException);
    expect(error.getResponse()).toEqual({
      error_code: ErrorCode.IMAGE_INVALID,
      message: 'Logo must be a PNG or JPG, 2 MB or smaller',
    });
  });
});
