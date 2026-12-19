import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { VALIDATION_PIPE_OPTIONS } from '../../common/validation-pipe-options';
import { AuditLogQueryDto } from './audit-log-query.dto';

const pipe = new ValidationPipe(VALIDATION_PIPE_OPTIONS);

async function transform(query: Record<string, unknown>) {
  const dto = (await pipe.transform(query, {
    type: 'query',
    metatype: AuditLogQueryDto,
  })) as AuditLogQueryDto;
  return dto;
}

describe('AuditLogQueryDto — query-string contract', () => {
  it('turns limit into a number and accepts a full cursor', async () => {
    const dto = await transform({
      limit: '25',
      before: '2026-12-01T10:00:00.000Z',
      beforeId: '550e8400-e29b-41d4-a716-446655440001',
    });

    expect(dto).toMatchObject({
      limit: 25,
      before: '2026-12-01T10:00:00.000Z',
      beforeId: '550e8400-e29b-41d4-a716-446655440001',
    });
  });

  it.each(['1', '200'])('accepts the limit boundary %s', async (limit) => {
    await expect(transform({ limit })).resolves.toMatchObject({
      limit: Number(limit),
    });
  });

  it.each([
    ['limit 0', { limit: '0' }],
    ['limit over 200', { limit: '201' }],
    ['non-numeric limit', { limit: 'abc' }],
    ['non-ISO before', { before: '01-12-2026' }],
    ['non-UUID beforeId', { beforeId: 'not-a-uuid' }],
  ])('refuses %s with 422', async (_label, query) => {
    await expect(transform(query)).rejects.toHaveProperty('status', 422);
  });
});
