import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LookupUserQueryDto } from './lookup-user-query.dto';

async function validatePlain(plain: object) {
  const dto = plainToInstance(LookupUserQueryDto, plain);
  const errors = await validate(dto);
  return { dto, errors: errors.map((e) => e.property) };
}

describe('LookupUserQueryDto validation', () => {
  it('trims a padded phone number', async () => {
    const { dto, errors } = await validatePlain({ phone: '  9876543210  ' });

    expect(errors).toEqual([]);
    expect(dto.phone).toBe('9876543210');
  });

  it('rejects a missing or whitespace-only phone', async () => {
    expect((await validatePlain({})).errors).toContain('phone');
    expect((await validatePlain({ phone: '   ' })).errors).toContain('phone');
    expect((await validatePlain({ phone: '' })).errors).toContain('phone');
  });

  it('rejects a non-string phone', async () => {
    expect((await validatePlain({ phone: 9876543210 })).errors).toContain(
      'phone',
    );
  });
});
