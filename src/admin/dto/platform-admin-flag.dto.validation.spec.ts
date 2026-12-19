import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PlatformAdminFlagDto } from './platform-admin-flag.dto';

async function errorsOf(plain: object) {
  return (await validate(plainToInstance(PlatformAdminFlagDto, plain))).map(
    (e) => e.property,
  );
}

describe('PlatformAdminFlagDto validation', () => {
  it.each([{ value: true }, { value: false }])(
    'accepts boolean %j',
    async (plain) => {
      expect(await errorsOf(plain)).toEqual([]);
    },
  );

  it.each([{}, { value: 'true' }, { value: 1 }, { value: null }])(
    'rejects non-boolean %j',
    async (plain) => {
      expect(await errorsOf(plain)).toContain('value');
    },
  );
});
