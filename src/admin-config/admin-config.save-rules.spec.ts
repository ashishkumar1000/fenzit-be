import { BadGatewayException, HttpException, Logger } from '@nestjs/common';
import { AdminConfigService } from './admin-config.service';
import { AppRoadblocksConfigDto } from './dto/app-roadblocks-config.dto';
import { PlayUnavailableError } from '../play-console/play-http';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PlayConsoleVersionService } from '../play-console/play-console-version.service';

type Row = { value: unknown; updated_at: string; updated_by: string | null };
type Mutate = (d: AppRoadblocksConfigDto) => void;

const T0 = '2026-11-01T00:00:00.000Z';
const MSG = 'Please update the Fenzit app to continue.';
const PLAY = 'https://play.google.com/store/apps/details?id=com.fenzit';
const IOS = 'https://apps.apple.com/app/id0000000000';

/** Stored values that exactly match fullDto(). */
const SEED: Record<string, unknown> = {
  min_supported_version_android: '1.4.2',
  force_update_message_android: MSG,
  store_url_android: PLAY,
  min_supported_version_ios: '1.0.0',
  force_update_message_ios: MSG,
  store_url_ios: IOS,
  support_email: 'help@fenzit.com',
  support_phone: '+919999900000',
  maintenance_banner: '',
  api_timeout_ms: 30000,
};

function fullDto(mutate?: Mutate): AppRoadblocksConfigDto {
  const d: AppRoadblocksConfigDto = {
    android: { minVersion: '1.4.2', message: MSG, storeUrl: PLAY },
    ios: { minVersion: '1.0.0', message: MSG, storeUrl: IOS },
    support: { email: 'help@fenzit.com', phone: '+919999900000' },
    app: { maintenanceBanner: '', apiTimeoutMs: 30000 },
  };
  mutate?.(d);
  return d;
}

describe('AdminConfigService — save rules and last-change read', () => {
  let service: AdminConfigService;
  let play: { latestLiveAndroidVersion: jest.Mock };
  let store: Map<string, Row>;
  let usersError: unknown;
  let upsert: jest.Mock;
  const users = new Map([
    ['admin-1', 'Test Admin One'],
    ['admin-2', 'Test Admin Two'],
  ]);

  const put = (
    key: string,
    value: unknown,
    at = T0,
    by: string | null = 'admin-0',
  ) => store.set(key, { value, updated_at: at, updated_by: by });
  const save = (mutate?: Mutate) =>
    service.saveAppRoadblocks('admin-1', fullDto(mutate));
  /** Rows of the most recent upsert call. */
  const lastRows = () =>
    (upsert.mock.calls.at(-1)?.[0] ?? []) as Array<Row & { key: string }>;

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    store = new Map();
    usersError = null;
    Object.entries(SEED).forEach(([k, v]) => put(k, v));
    upsert = jest.fn(async (rows: Array<Row & { key: string }>) => {
      rows.forEach((r) => store.set(r.key, r));
      return { error: null };
    });
    const usersTable = {
      select: () => ({
        in: (_c: string, ids: string[]) =>
          Promise.resolve(
            usersError
              ? { data: null, error: usersError }
              : {
                  data: ids
                    .filter((id) => users.has(id))
                    .map((id) => ({ id, name: users.get(id) })),
                  error: null,
                },
          ),
      }),
    };
    const configTable = {
      select: (cols: string) => ({
        in: (_c: string, keys: string[]) =>
          Promise.resolve({
            data: [...store]
              .filter(([k]) => keys.includes(k))
              .map(([key, r]) =>
                cols.includes('updated_at')
                  ? { key, ...r }
                  : { key, value: r.value },
              ),
            error: null,
          }),
      }),
      upsert,
    };
    const from = jest.fn((t: string) =>
      t === 'users' ? usersTable : configTable,
    );
    const factory = {
      createAdmin: jest.fn(() => ({ from })),
    } as unknown as SupabaseClientFactory;
    play = { latestLiveAndroidVersion: jest.fn().mockResolvedValue('1.4.3') };
    service = new AdminConfigService(
      factory,
      play as unknown as PlayConsoleVersionService,
    );
  });

  afterEach(() => jest.restoreAllMocks());
  describe('save writes only what changed', () => {
    it('writes nothing when no value changed, and still returns the view', async () => {
      const view = await save();
      expect(upsert).not.toHaveBeenCalled();
      expect(view.android.minVersion).toBe('1.4.2');
      expect(view.app.apiTimeoutMs).toBe(30000);
    });

    it('upserts only the changed keys, in one call keyed on "key"', async () => {
      await save((d) => {
        d.ios.minVersion = '1.0.1';
        d.support.email = 'new@fenzit.com';
      });

      expect(upsert).toHaveBeenCalledTimes(1);
      expect(upsert.mock.calls[0][1]).toEqual({ onConflict: 'key' });
      expect(
        lastRows()
          .map((r) => r.key)
          .sort(),
      ).toEqual(['min_supported_version_ios', 'support_email']);
    });

    it.each<[string, Mutate, string, unknown]>([
      [
        'android minVersion',
        (d) => (d.android.minVersion = '1.4.1'),
        'min_supported_version_android',
        '1.4.1',
      ],
      [
        'android message',
        (d) => (d.android.message = 'Update now.'),
        'force_update_message_android',
        'Update now.',
      ],
      [
        'android storeUrl',
        (d) => (d.android.storeUrl = PLAY + '&x=1'),
        'store_url_android',
        PLAY + '&x=1',
      ],
      [
        'ios minVersion',
        (d) => (d.ios.minVersion = '1.0.1'),
        'min_supported_version_ios',
        '1.0.1',
      ],
      [
        'ios message',
        (d) => (d.ios.message = 'Update now.'),
        'force_update_message_ios',
        'Update now.',
      ],
      [
        'ios storeUrl',
        (d) => (d.ios.storeUrl = IOS + '1'),
        'store_url_ios',
        IOS + '1',
      ],
      [
        'support email',
        (d) => (d.support.email = 'new@fenzit.com'),
        'support_email',
        'new@fenzit.com',
      ],
      [
        'support phone',
        (d) => (d.support.phone = '+919999900001'),
        'support_phone',
        '+919999900001',
      ],
      [
        'maintenance banner',
        (d) => (d.app!.maintenanceBanner = 'Planned work tonight.'),
        'maintenance_banner',
        'Planned work tonight.',
      ],
      [
        'api timeout',
        (d) => (d.app!.apiTimeoutMs = 45000),
        'api_timeout_ms',
        45000,
      ],
    ])(
      'maps a changed %s to its own app_config key',
      async (_n, mutate, key, value) => {
        await save(mutate);

        expect(lastRows()).toEqual([expect.objectContaining({ key, value })]);
      },
    );

    it('stamps every written row with the actor id and a current ISO updated_at', async () => {
      const before = Date.now();
      await save((d) => {
        d.android.message = 'Update now.';
        d.app!.apiTimeoutMs = 45000;
      });

      expect(lastRows()).toHaveLength(2);
      for (const row of lastRows()) {
        expect(row.updated_by).toBe('admin-1');
        expect(row.updated_at).toMatch(
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
        );
        expect(Date.parse(row.updated_at)).toBeGreaterThanOrEqual(before);
      }
    });

    it('does not touch banner or timeout when an older client omits the app block', async () => {
      put('maintenance_banner', 'Old banner');

      await save((d) => {
        delete d.app;
        d.android.message = 'Update now.';
      });

      expect(lastRows().map((r) => r.key)).toEqual([
        'force_update_message_android',
      ]);
      expect(store.get('maintenance_banner')?.value).toBe('Old banner');
    });

    it('saves an empty banner as empty, so the banner is hidden', async () => {
      put('maintenance_banner', 'Planned work tonight.');

      const view = await save(
        (d) => (d.app = { maintenanceBanner: '', apiTimeoutMs: 30000 }),
      );

      expect(lastRows()).toEqual([
        expect.objectContaining({ key: 'maintenance_banner', value: '' }),
      ]);
      expect(view.app.maintenanceBanner).toBe('');
    });

    it('rewrites a stored string timeout as a number', async () => {
      put('api_timeout_ms', '30000');

      await save();
      expect(lastRows()).toEqual([
        expect.objectContaining({ key: 'api_timeout_ms', value: 30000 }),
      ]);
    });

    it('writes a changed timeout as a JS number', async () => {
      await save((d) => (d.app!.apiTimeoutMs = 45000));
      expect(typeof lastRows()[0].value).toBe('number');
    });

    it('reads a saved timeout back as a number', async () => {
      await save((d) => (d.app!.apiTimeoutMs = 45000));
      expect((await service.getAppRoadblocks()).app.apiTimeoutMs).toBe(45000);
    });

    it('accepts an Android minimum moving from 1.4.2 to 1.4.3 when live is 1.4.3', async () => {
      await save((d) => (d.android.minVersion = '1.4.3'));

      expect(play.latestLiveAndroidVersion).toHaveBeenCalledTimes(1);
      expect(lastRows()).toEqual([
        expect.objectContaining({
          key: 'min_supported_version_android',
          value: '1.4.3',
        }),
      ]);
    });
  });

  describe('Android minimum lockout guard', () => {
    it('refuses a minimum above the live Play version with 422 and writes nothing', async () => {
      const err = await save((d) => (d.android.minVersion = '1.4.4')).catch(
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(422);
      expect(upsert).not.toHaveBeenCalled();
    });

    it('answers 502 and writes nothing when Google Play cannot be asked', async () => {
      play.latestLiveAndroidVersion.mockRejectedValueOnce(
        new PlayUnavailableError('play down'),
      );

      const err = await save((d) => (d.android.minVersion = '1.4.3')).catch(
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(BadGatewayException);
      expect(upsert).not.toHaveBeenCalled();
    });

    it('asks Play fresh (bypassing the cache) when it checks a minimum', async () => {
      await save((d) => (d.android.minVersion = '1.4.3'));

      expect(play.latestLiveAndroidVersion).toHaveBeenCalledWith({
        fresh: true,
      });
    });

    it('orders versions numerically, so 1.10.0 is above live 1.9.0 and is refused', async () => {
      play.latestLiveAndroidVersion.mockResolvedValue('1.9.0');

      const err = await save((d) => (d.android.minVersion = '1.10.0')).catch(
        (e: unknown) => e,
      );

      expect((err as HttpException).getStatus()).toBe(422);
      expect(upsert).not.toHaveBeenCalled();
    });

    it('does not ask Play when the Android minimum is unchanged', async () => {
      await save((d) => (d.ios.minVersion = '1.0.1'));

      expect(play.latestLiveAndroidVersion).not.toHaveBeenCalled();
    });
  });

  describe('read', () => {
    it('returns null for a missing key, and for a stored timeout that is a string', async () => {
      store.delete('support_phone');
      put('api_timeout_ms', '30000');

      const view = await service.getAppRoadblocks();

      expect(view.support.phone).toBeNull();
      expect(view.app.apiTimeoutMs).toBeNull();
    });

    it('compares timestamps as instants, even with mixed offsets and fraction lengths', async () => {
      store.clear();
      // 09:30+05:30 is 04:00Z, so this row is OLDER than the 05:00Z one.
      put(
        'min_supported_version_android',
        '1.4.2',
        '2026-11-20T09:30:00+05:30',
        'admin-1',
      );
      put(
        'force_update_message_android',
        MSG,
        '2026-11-20T05:00:00.5Z',
        'admin-2',
      );

      const view = await service.getAppRoadblocks();

      expect(view.lastChange.android).toEqual({
        at: '2026-11-20T05:00:00.5Z',
        byName: 'Test Admin Two',
      });
    });

    it('picks the newest updated_at per section, comparing dates as dates', async () => {
      store.clear();
      put(
        'min_supported_version_android',
        '1.4.2',
        '2026-10-05T09:00:00.000Z',
        'admin-1',
      );
      put(
        'force_update_message_android',
        MSG,
        '2026-11-20T09:00:00.000Z',
        'admin-2',
      );
      put('store_url_android', PLAY, '2026-09-30T09:00:00.000Z', 'admin-1');

      const view = await service.getAppRoadblocks();

      expect(view.lastChange.android).toEqual({
        at: '2026-11-20T09:00:00.000Z',
        byName: 'Test Admin Two',
      });
    });

    it('gives null lastChange for a section with no rows', async () => {
      store.clear();
      put('min_supported_version_android', '1.4.2');

      const view = await service.getAppRoadblocks();

      expect([
        view.lastChange.ios,
        view.lastChange.support,
        view.lastChange.app,
      ]).toEqual([null, null, null]);
    });

    it('gives byName null when updated_by is null or the user row is gone', async () => {
      store.clear();
      put('support_email', 'help@fenzit.com', '2026-11-02T00:00:00.000Z', null);
      put(
        'maintenance_banner',
        'Hi',
        '2026-11-03T00:00:00.000Z',
        'deleted-user',
      );

      const view = await service.getAppRoadblocks();

      expect(view.lastChange.support).toEqual({
        at: '2026-11-02T00:00:00.000Z',
        byName: null,
      });
      expect(view.lastChange.app).toEqual({
        at: '2026-11-03T00:00:00.000Z',
        byName: null,
      });
    });

    it('loads with null names when the users lookup fails, and logs a warning', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      usersError = { message: 'users table unavailable' };

      const view = await service.getAppRoadblocks();

      expect(view.android.minVersion).toBe('1.4.2');
      expect(view.lastChange.android).toEqual({ at: T0, byName: null });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('last changed by'),
        expect.objectContaining({ error: usersError }),
      );
    });
  });
});
