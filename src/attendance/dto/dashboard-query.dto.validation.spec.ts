import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DashboardQueryDto } from './dashboard-query.dto';

describe('DashboardQueryDto validation', () => {
  async function errorsFor(plain: Record<string, unknown>) {
    const instance = plainToInstance(DashboardQueryDto, plain);
    return { instance, errors: await validate(instance) };
  }

  it('accepts an omitted or well-formed officeId', async () => {
    expect((await errorsFor({})).errors).toHaveLength(0);
    expect(
      (
        await errorsFor({
          officeId: '00000000-0000-4000-8000-0000000000a1',
        })
      ).errors,
    ).toHaveLength(0);
  });

  it('accepts a non-v4 UUID because the filter is loose', async () => {
    expect(
      (
        await errorsFor({
          officeId: '00000000-0000-0000-0000-000000000001',
        })
      ).errors,
    ).toHaveLength(0);
  });

  it.each(['not-a-uuid', '12345', ''])(
    'rejects malformed officeId %p with the plain message',
    async (officeId) => {
      const { errors } = await errorsFor({ officeId });
      expect(
        errors.find((e) => e.property === 'officeId')?.constraints,
      ).toEqual({ isUuid: 'officeId must be a UUID' });
    },
  );
});
