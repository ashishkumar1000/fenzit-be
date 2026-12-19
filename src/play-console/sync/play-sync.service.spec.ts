import { PlayApiError, PlayUnavailableError } from '../play-http';
import { PlaySyncService, SYNC_KINDS } from './play-sync.service';

function make(
  over: {
    enabled?: boolean;
    configured?: boolean;
    reviewsSync?: jest.Mock;
  } = {},
) {
  const snapshots = {
    save: jest.fn().mockResolvedValue(undefined),
    fail: jest.fn().mockResolvedValue(undefined),
  };
  const auth = {
    isConfigured: () => over.configured ?? true,
    accessToken: jest.fn().mockResolvedValue('t'),
    forgetToken: jest.fn(),
  };
  const reviews = { sync: over.reviewsSync ?? jest.fn().mockResolvedValue(3) };
  const config = { get: () => over.enabled ?? true };
  const svc = new PlaySyncService(
    auth as never,
    {} as never,
    snapshots as never,
    reviews as never,
    config as never,
  );
  return { svc, snapshots, auth, reviews };
}
const flush = () => new Promise((r) => setImmediate(r));

describe('PlaySyncService.syncKind', () => {
  it('saves the fetched payload and returns null', async () => {
    const { svc, snapshots } = make();
    expect(await svc.syncKind('reviews')).toBeNull();
    expect(snapshots.save).toHaveBeenCalledWith('reviews', { synced: 3 });
  });
  it.each([
    [401, 'permission'],
    [403, 'permission'],
    [500, 'unavailable'],
    [429, 'unavailable'],
  ])('Google %i is recorded as %s, never thrown', async (status, reason) => {
    const { svc, snapshots } = make({
      reviewsSync: jest.fn().mockRejectedValue(new PlayApiError(status)),
    });
    expect(await svc.syncKind('reviews')).toBe(reason);
    expect(snapshots.fail).toHaveBeenCalledWith('reviews', reason);
  });
  it('401 drops the cached token so the next run signs in again', async () => {
    const { svc, auth } = make({
      reviewsSync: jest.fn().mockRejectedValue(new PlayApiError(401)),
    });
    await svc.syncKind('reviews');
    expect(auth.forgetToken).toHaveBeenCalled();
  });
  it('a timeout or a plain bug is "unavailable"', async () => {
    for (const e of [new PlayUnavailableError('slow'), new Error('boom')]) {
      const { svc } = make({ reviewsSync: jest.fn().mockRejectedValue(e) });
      expect(await svc.syncKind('reviews')).toBe('unavailable');
    }
  });
  it('still returns the reason when recording the failure also fails', async () => {
    const { svc, snapshots } = make({
      reviewsSync: jest.fn().mockRejectedValue(new PlayApiError(500)),
    });
    snapshots.fail.mockRejectedValue(new Error('db down'));
    await expect(svc.syncKind('reviews')).resolves.toBe('unavailable');
  });
});

describe('PlaySyncService.refresh', () => {
  it('starts every kind the first time, then skips them for 10 minutes', async () => {
    const { svc } = make();
    const first = svc.refresh(['reviews', 'tracks']);
    expect(first).toEqual({ started: ['reviews', 'tracks'], skipped: [] });
    await flush();
    const again = svc.refresh(['reviews', 'listing']);
    expect(again.skipped).toEqual(['reviews']);
    expect(again.started).toEqual(['listing']);
  });
  it('a kind that failed may be retried straight away', async () => {
    const { svc } = make({
      reviewsSync: jest.fn().mockRejectedValue(new PlayApiError(500)),
    });
    svc.refresh(['reviews']);
    await flush();
    await flush();
    expect(svc.refresh(['reviews']).started).toEqual(['reviews']);
  });
  it('after 10 minutes the kind is due again', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const { svc } = make();
      svc.refresh(['reviews']);
      await flush();
      jest.setSystemTime(Date.now() + 10 * 60_000 + 1);
      expect(svc.refresh(['reviews']).started).toEqual(['reviews']);
    } finally {
      jest.useRealTimers();
    }
  });
  it('answers at once, before any Google call finishes', () => {
    const { svc } = make({
      reviewsSync: jest.fn(() => new Promise(() => undefined)),
    });
    expect(svc.refresh(['reviews']).started).toEqual(['reviews']);
  });
});

describe('PlaySyncService.onModuleInit', () => {
  it.each([[{ enabled: false }], [{ configured: false }]])(
    'stays off with %j (no timer, so no leaked handle)',
    (over) => {
      const { svc } = make(over);
      svc.onModuleInit();
      expect((svc as unknown as { timer: unknown }).timer).toBeNull();
    },
  );
  it('arms a timer when enabled and configured; destroy clears it', () => {
    const { svc } = make();
    svc.onModuleInit();
    expect((svc as unknown as { timer: unknown }).timer).not.toBeNull();
    svc.onModuleDestroy();
  });
});

describe('PlaySyncService scheduled tick', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  function armed() {
    const made = make();
    const syncKind = jest.spyOn(made.svc, 'syncKind').mockResolvedValue(null);
    made.svc.onModuleInit();
    return { ...made, syncKind };
  }

  it('syncs every kind once inside a configured IST slot and skips later ticks in that slot', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    // 21:30 UTC is 03:00 Asia/Kolkata, one of the configured quiet hours.
    jest.setSystemTime(new Date('2026-12-17T21:30:00.000Z'));
    const { svc, syncKind } = armed();
    try {
      await jest.advanceTimersByTimeAsync(5 * 60_000);

      expect(syncKind.mock.calls.map((call) => call[0])).toEqual(SYNC_KINDS);

      await jest.advanceTimersByTimeAsync(5 * 60_000);
      expect(syncKind).toHaveBeenCalledTimes(SYNC_KINDS.length);
    } finally {
      svc.onModuleDestroy();
    }
  });

  it('does not sync when the tick lands outside the configured IST hours', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    // 06:30 UTC is 12:00 Asia/Kolkata, outside the quiet hours.
    jest.setSystemTime(new Date('2026-12-18T06:30:00.000Z'));
    const { svc, syncKind } = armed();
    try {
      await jest.advanceTimersByTimeAsync(5 * 60_000);

      expect(syncKind).not.toHaveBeenCalled();
    } finally {
      svc.onModuleDestroy();
    }
  });
});
