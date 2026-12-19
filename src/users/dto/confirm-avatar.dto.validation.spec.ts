import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ConfirmAvatarDto } from './confirm-avatar.dto';

const valid = {
  key: 'avatars/0f1e2d3c-4b5a-4968-8778-6f5e4d3c2b1a/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d.jpg',
};

async function errorsOf(plain: object) {
  return (await validate(plainToInstance(ConfirmAvatarDto, plain))).map(
    (e) => e.property,
  );
}

describe('ConfirmAvatarDto validation', () => {
  it('accepts the avatar key shape for jpg and png', async () => {
    expect(await errorsOf(valid)).toEqual([]);
    expect(
      await errorsOf({ key: valid.key.replace(/\.jpg$/, '.png') }),
    ).toEqual([]);
  });

  it.each([
    {},
    { key: 'avatars/other/photo.jpg' },
    { key: valid.key.replace(/\.jpg$/, '.gif') },
    { key: valid.key.replace(/^avatars\//, 'logos/') },
    {
      key: '../avatars/0f1e2d3c-4b5a-4968-8778-6f5e4d3c2b1a/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d.jpg',
    },
    { key: 123 },
  ])('rejects invalid key %j', async (plain) => {
    expect(await errorsOf(plain)).toContain('key');
  });
});
