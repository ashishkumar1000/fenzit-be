import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AVATAR_MAX_BYTES } from '../avatar.constants';
import { AvatarUploadRequestDto } from './avatar-upload-request.dto';

async function errorsOf(plain: object) {
  return (await validate(plainToInstance(AvatarUploadRequestDto, plain))).map(
    (e) => e.property,
  );
}

describe('AvatarUploadRequestDto validation', () => {
  it.each([
    { mimeType: 'image/jpeg', sizeBytes: 1 },
    { mimeType: 'image/png', sizeBytes: AVATAR_MAX_BYTES },
  ])('accepts %j', async (plain) => {
    expect(await errorsOf(plain)).toEqual([]);
  });

  it.each([
    { mimeType: 'image/gif', sizeBytes: 1024 },
    { mimeType: 'application/pdf', sizeBytes: 1024 },
    { sizeBytes: 1024 },
    { mimeType: 'image/png', sizeBytes: 0 },
    { mimeType: 'image/png', sizeBytes: AVATAR_MAX_BYTES + 1 },
    { mimeType: 'image/png', sizeBytes: 1.5 },
    { mimeType: 'image/png', sizeBytes: '1024' },
  ])('rejects %j', async (plain) => {
    expect((await errorsOf(plain)).length).toBeGreaterThan(0);
  });
});
