import {
  BadGatewayException,
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import {
  compareVersionNames,
  PlayConsoleVersionService,
  PlayUnavailableError,
} from '../play-console/play-console-version.service';
import { AppRoadblocksConfigDto } from './dto/app-roadblocks-config.dto';
import { lastChanges } from './last-changes';

/** The app_config keys behind the roadblock screens, per platform. */
const KEYS = {
  android: {
    minVersion: 'min_supported_version_android',
    message: 'force_update_message_android',
    storeUrl: 'store_url_android',
  },
  ios: {
    minVersion: 'min_supported_version_ios',
    message: 'force_update_message_ios',
    storeUrl: 'store_url_ios',
  },
  support: { email: 'support_email', phone: 'support_phone' },
  app: { banner: 'maintenance_banner', timeout: 'api_timeout_ms' },
} as const;

/** Which keys belong to which settings card, for "last changed by". */
const SECTION_KEYS: Record<string, string[]> = {
  android: Object.values(KEYS.android),
  ios: Object.values(KEYS.ios),
  support: Object.values(KEYS.support),
  app: Object.values(KEYS.app),
};

const ALL_KEYS: string[] = [
  KEYS.android.minVersion,
  KEYS.android.message,
  KEYS.android.storeUrl,
  KEYS.ios.minVersion,
  KEYS.ios.message,
  KEYS.ios.storeUrl,
  KEYS.support.email,
  KEYS.support.phone,
  KEYS.app.banner,
  KEYS.app.timeout,
];

/** Read shape (and PUT echo): values are null when a row is missing. */
export interface AppRoadblocksConfigView {
  android: {
    minVersion: string | null;
    message: string | null;
    storeUrl: string | null;
  };
  ios: {
    minVersion: string | null;
    message: string | null;
    storeUrl: string | null;
  };
  support: { email: string | null; phone: string | null };
  app: { maintenanceBanner: string | null; apiTimeoutMs: number | null };
  /** Newest change per card: when and by whom (null = never saved here). */
  lastChange: Record<
    'android' | 'ios' | 'support' | 'app',
    { at: string; byName: string | null } | null
  >;
  /**
   * The Android version live on Google Play, or null when Play cannot be asked
   * right now. Read-only. Absent on a save response: a save does not ask Play.
   */
  liveAndroidVersion?: string | null;
}

@Injectable()
export class AdminConfigService {
  private readonly logger = new Logger(AdminConfigService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly playConsole: PlayConsoleVersionService,
  ) {}

  /** The stored config plus the live Play version, for the admin page. */
  async getAppRoadblocks(): Promise<AppRoadblocksConfigView> {
    const stored = await this.readStoredRoadblocks();
    let liveAndroidVersion: string | null = null;
    try {
      liveAndroidVersion = await this.playConsole.latestLiveAndroidVersion();
    } catch (error) {
      // The page still loads without the reference; the save path refuses on its own.
      const reason =
        error instanceof PlayUnavailableError
          ? error.message
          : error instanceof Error
            ? error.name
            : 'unknown error';
      this.logger.warn(`Live Android version unavailable: ${reason}`);
    }
    return { ...stored, liveAndroidVersion };
  }

  /** Reads straight from the table (not the app's cache), so the form shows the truth. */
  private async readStoredRoadblocks(): Promise<
    Omit<AppRoadblocksConfigView, 'liveAndroidVersion'>
  > {
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('app_config')
      .select('key, value, updated_at, updated_by')
      .in('key', ALL_KEYS);
    if (error || !data) {
      this.logger.error('Failed to read roadblock config:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to read the roadblock config',
      });
    }
    const rows = data as Array<{
      key: string;
      value: unknown;
      updated_at: string;
      updated_by: string | null;
    }>;
    const values = new Map(rows.map((r) => [r.key, r.value]));
    const text = (key: string) => {
      const v = values.get(key);
      return typeof v === 'string' ? v : null;
    };
    // The app drops a timeout that is not a number, so read it back as one only.
    const timeout = values.get(KEYS.app.timeout);
    return {
      android: {
        minVersion: text(KEYS.android.minVersion),
        message: text(KEYS.android.message),
        storeUrl: text(KEYS.android.storeUrl),
      },
      ios: {
        minVersion: text(KEYS.ios.minVersion),
        message: text(KEYS.ios.message),
        storeUrl: text(KEYS.ios.storeUrl),
      },
      support: {
        email: text(KEYS.support.email),
        phone: text(KEYS.support.phone),
      },
      app: {
        maintenanceBanner: text(KEYS.app.banner),
        apiTimeoutMs: typeof timeout === 'number' ? timeout : null,
      },
      lastChange: await lastChanges(
        this.supabaseFactory,
        this.logger,
        SECTION_KEYS,
        rows,
      ),
    };
  }

  /**
   * Writes all roadblock keys in one upsert (one statement, so it is
   * all-or-nothing). The legacy keys min_supported_version and
   * force_update_message are no longer written: they used to copy the Android
   * values, which blocked iOS builds with Android's rule. Old binaries that
   * still read them see the value left in the database.
   */
  async saveAppRoadblocks(
    actorId: string,
    dto: AppRoadblocksConfigDto,
  ): Promise<AppRoadblocksConfigView> {
    // The Android minimum must not be above the version live on Google Play.
    // Checked only when it changes, so unrelated edits never depend on Play.
    const stored = await this.readStoredRoadblocks();
    if (dto.android.minVersion !== stored.android.minVersion) {
      await this.assertNotAboveLivePlayVersion(dto.android.minVersion);
    }

    const now = new Date().toISOString();
    const pairs: Array<[string, unknown]> = [
      [KEYS.android.minVersion, dto.android.minVersion],
      [KEYS.android.message, dto.android.message],
      [KEYS.android.storeUrl, dto.android.storeUrl],
      [KEYS.ios.minVersion, dto.ios.minVersion],
      [KEYS.ios.message, dto.ios.message],
      [KEYS.ios.storeUrl, dto.ios.storeUrl],
      [KEYS.support.email, dto.support.email],
      [KEYS.support.phone, dto.support.phone],
    ];
    // Older clients leave `app` out; then those two keys are not touched.
    if (dto.app) {
      pairs.push(
        [KEYS.app.banner, dto.app.maintenanceBanner],
        [KEYS.app.timeout, dto.app.apiTimeoutMs],
      );
    }
    // Only keys whose value changed are written, so "last changed by" stays honest.
    const current = await this.readRawValues();
    const changed = pairs.filter(([key, value]) => current.get(key) !== value);
    if (changed.length === 0) return this.readStoredRoadblocks();
    const rows = changed.map(([key, value]) => ({
      key,
      value,
      updated_at: now,
      updated_by: actorId,
    }));

    const { error } = await this.supabaseFactory
      .createAdmin()
      .from('app_config')
      .upsert(rows, { onConflict: 'key' });
    if (error) {
      this.logger.error('Failed to save roadblock config:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to save the roadblock config',
      });
    }

    // Audit line: who changed which keys. Values are not logged.
    this.logger.log(
      `Roadblock config saved by ${actorId}; keys: ${changed.map(([k]) => k).join(', ')}`,
    );
    // The save answers with the stored values only; it does not ask Google Play.
    return this.readStoredRoadblocks();
  }

  private async readRawValues(): Promise<Map<string, unknown>> {
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .from('app_config')
      .select('key, value')
      .in('key', ALL_KEYS);
    if (error || !data) {
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to read the roadblock config',
      });
    }
    return new Map(
      (data as Array<{ key: string; value: unknown }>).map((r) => [
        r.key,
        r.value,
      ]),
    );
  }

  /**
   * Refuses an Android minimum that is newer than the live Play version: users
   * would be locked out with no build to update to. Play unreachable → 502, so
   * the admin retries; nothing is saved on a guess.
   */
  private async assertNotAboveLivePlayVersion(
    minVersion: string,
  ): Promise<void> {
    let live: string;
    try {
      live = await this.playConsole.latestLiveAndroidVersion({ fresh: true });
    } catch (error) {
      const reason =
        error instanceof PlayUnavailableError
          ? error.message
          : `unexpected ${(error as Error).name}`;
      this.logger.error(`Play version check failed: ${reason}`);
      throw new BadGatewayException({
        error_code: ErrorCode.PLAY_UPSTREAM_ERROR,
        message:
          "Can't check Google Play right now. Try saving again in a minute.",
      });
    }
    if (compareVersionNames(minVersion, live) > 0) {
      throw new HttpException(
        {
          error_code: ErrorCode.VALIDATION_ERROR,
          message: `Version ${minVersion} isn't live on Google Play yet. The latest live Android version is ${live}.`,
        },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
  }
}
