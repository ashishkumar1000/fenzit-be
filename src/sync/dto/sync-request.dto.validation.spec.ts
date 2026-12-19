import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SyncRequestDto } from './sync-request.dto';

async function errorsFor(plain: Record<string, unknown>) {
  const instance = plainToInstance(SyncRequestDto, plain);
  return { instance, errors: await validate(instance) };
}

function props(errors: Array<{ property: string }>): string[] {
  return errors.map((e) => e.property);
}

describe('SyncRequestDto validation', () => {
  it('accepts an empty body and an ISO-8601 timestamp', async () => {
    expect((await errorsFor({})).errors).toHaveLength(0);
    expect(
      (
        await errorsFor({
          lastSyncedAt: '2026-06-21T10:00:00.000Z',
        })
      ).errors,
    ).toHaveLength(0);
    expect(
      (
        await errorsFor({
          lastSyncedAt: '2026-06-21T10:00:00+05:30',
        })
      ).errors,
    ).toHaveLength(0);
  });

  it.each([
    'not-a-date',
    '2026-06-21T25:00:00Z',
    '2026-06-21T10:00:00.000Z-extra',
    '',
    42,
  ])('rejects malformed lastSyncedAt %p', async (lastSyncedAt) => {
    expect(props((await errorsFor({ lastSyncedAt })).errors)).toContain(
      'lastSyncedAt',
    );
  });
});
