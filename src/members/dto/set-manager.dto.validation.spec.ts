import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { VALIDATION_PIPE_OPTIONS } from '../../common/validation-pipe-options';
import { SetManagerDto } from './set-manager.dto';

const pipe = new ValidationPipe(VALIDATION_PIPE_OPTIONS);

async function transform(body: Record<string, unknown>) {
  const dto = (await pipe.transform(body, {
    type: 'body',
    metatype: SetManagerDto,
  })) as SetManagerDto;
  return dto;
}

describe('SetManagerDto — manager assignment body', () => {
  it('accepts a valid member id', async () => {
    await expect(
      transform({ managerId: '550e8400-e29b-41d4-a716-446655440001' }),
    ).resolves.toMatchObject({
      managerId: '550e8400-e29b-41d4-a716-446655440001',
    });
  });

  it('accepts null as the clear verb', async () => {
    await expect(transform({ managerId: null })).resolves.toMatchObject({
      managerId: null,
    });
  });

  it('refuses a missing managerId key with 422, never treating it as no change', async () => {
    await expect(transform({})).rejects.toHaveProperty('status', 422);
  });

  it('refuses a malformed managerId with 422', async () => {
    await expect(transform({ managerId: 'not-a-uuid' })).rejects.toHaveProperty(
      'status',
      422,
    );
  });
});
