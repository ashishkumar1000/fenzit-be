import { InMemoryOtpSessionStore } from './in-memory-otp-session.store';
import type { OtpSession } from './otp-session-store';

interface CacheTtlEntry {
  value: unknown;
  ttl?: number;
}

function fakeCache() {
  const store = new Map<string, CacheTtlEntry>();
  const cache = {
    store,
    get: jest.fn(async (key: string) => store.get(key)?.value),
    set: jest.fn(async (key: string, value: unknown, ttl?: number) => {
      store.set(key, { value, ttl });
      return value;
    }),
    del: jest.fn(async (key: string) => {
      store.delete(key);
      return true;
    }),
  };
  return cache;
}

describe('InMemoryOtpSessionStore', () => {
  const session: OtpSession = {
    countryCode: '+91',
    phoneNumber: '9876543210',
    otpHash: 'hash',
    attempts: 0,
    locked: false,
    expiresAt: 1_000_000,
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stores a session under the otp:session prefix with a millisecond ttl', async () => {
    const cache = fakeCache();
    const store = new InMemoryOtpSessionStore(cache as never);

    await store.set('session-1', session, 300);

    expect(cache.set).toHaveBeenCalledWith(
      'otp:session:session-1',
      session,
      300_000,
    );
    expect(cache.store.get('otp:session:session-1')).toEqual({
      value: session,
      ttl: 300_000,
    });
  });

  it('returns the stored session, or null when it is absent/expired', async () => {
    const cache = fakeCache();
    const store = new InMemoryOtpSessionStore(cache as never);
    await store.set('session-1', session, 300);

    await expect(store.get('session-1')).resolves.toEqual(session);
    await expect(store.get('missing')).resolves.toBeNull();
    expect(cache.get).toHaveBeenCalledWith('otp:session:session-1');
    expect(cache.get).toHaveBeenCalledWith('otp:session:missing');
  });

  it('deletes the session key', async () => {
    const cache = fakeCache();
    const store = new InMemoryOtpSessionStore(cache as never);
    await store.set('session-1', session, 300);

    await store.delete('session-1');

    expect(cache.del).toHaveBeenCalledWith('otp:session:session-1');
    await expect(store.get('session-1')).resolves.toBeNull();
  });

  it('starts a rate-limit window at count 1 with the full ttl', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const cache = fakeCache();
    const store = new InMemoryOtpSessionStore(cache as never);

    const result = await store.increment('+919876543210', 600);

    expect(result).toEqual({ count: 1, windowRemainingSeconds: 600 });
    expect(cache.set).toHaveBeenCalledWith(
      'otp:rate:+919876543210',
      { count: 1, expiresAt: 1_600_000 },
      600_000,
    );
  });

  it('increments an existing window while preserving its original expiry', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const cache = fakeCache();
    cache.store.set('otp:rate:+919876543210', {
      value: { count: 2, expiresAt: 1_002_500 },
    });
    const store = new InMemoryOtpSessionStore(cache as never);

    const result = await store.increment('+919876543210', 600);

    expect(result).toEqual({ count: 3, windowRemainingSeconds: 3 });
    expect(cache.set).toHaveBeenCalledWith(
      'otp:rate:+919876543210',
      { count: 3, expiresAt: 1_002_500 },
      2_500,
    );
  });

  it('clamps an almost-expired window to one millisecond/second remaining', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const cache = fakeCache();
    cache.store.set('otp:rate:+919876543210', {
      value: { count: 4, expiresAt: 999_900 },
    });
    const store = new InMemoryOtpSessionStore(cache as never);

    const result = await store.increment('+919876543210', 600);

    expect(result).toEqual({ count: 5, windowRemainingSeconds: 1 });
    expect(cache.set).toHaveBeenCalledWith(
      'otp:rate:+919876543210',
      { count: 5, expiresAt: 999_900 },
      1,
    );
  });
});
