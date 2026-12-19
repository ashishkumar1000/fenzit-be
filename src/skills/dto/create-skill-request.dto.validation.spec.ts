import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateSkillRequestDto } from './create-skill-request.dto';

async function check(plain: object) {
  const dto = plainToInstance(CreateSkillRequestDto, plain);
  const errors = await validate(dto);
  return { dto, errors: errors.map((e) => e.property) };
}

describe('CreateSkillRequestDto validation', () => {
  it('trims the name before validation', async () => {
    const { dto, errors } = await check({ name: '  Geyser repair  ' });

    expect(errors).toEqual([]);
    expect(dto.name).toBe('Geyser repair');
  });

  it.each(['Geyser', 'AB', 'a'.repeat(60), '🔧'.repeat(60)])(
    'accepts 2 to 60 code points: %j',
    async (name) => {
      expect((await check({ name })).errors).toEqual([]);
    },
  );

  it.each([
    { name: 'A' },
    { name: 'a'.repeat(61) },
    { name: '🔧'.repeat(61) },
    { name: '   ' },
    { name: '' },
    { name: 42 },
    {},
  ])('rejects invalid name %j', async (plain) => {
    expect((await check(plain)).errors).toContain('name');
  });
});
