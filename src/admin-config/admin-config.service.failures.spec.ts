import { InternalServerErrorException, Logger } from '@nestjs/common';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { PlayConsoleVersionService } from '../play-console/play-console-version.service';
import { AdminConfigService } from './admin-config.service';
import type { AppRoadblocksConfigDto } from './dto/app-roadblocks-config.dto';

function makeService(
  opts: {
    readError?: unknown;
    rawError?: unknown;
    upsertError?: unknown;
  } = {},
) {
  const storedRow = {
    key: 'min_supported_version_android',
    value: '1.4.2',
    updated_at: '2026-11-01T00:00:00.000Z',
    updated_by: null,
  };
  let readCall = 0;
  const upsert = jest
    .fn()
    .mockResolvedValue({ error: opts.upsertError ?? null });
  const from = jest.fn((table: string) => {
    if (table !== 'app_config') throw new Error(`unexpected table ${table}`);
    return {
      select: () => ({
        in: () => {
          readCall += 1;
          if (readCall === 1)
            return Promise.resolve(
              opts.readError
                ? { data: null, error: opts.readError }
                : { data: [storedRow], error: null },
            );
          return Promise.resolve(
            opts.rawError
              ? { data: null, error: opts.rawError }
              : {
                  data: [{ key: storedRow.key, value: storedRow.value }],
                  error: null,
                },
          );
        },
      }),
      upsert,
    };
  });
  const factory = {
    createAdmin: jest.fn(() => ({ from })),
  } as unknown as SupabaseClientFactory;
  const play = {
    latestLiveAndroidVersion: jest.fn().mockResolvedValue('1.4.3'),
  };
  const service = new AdminConfigService(
    factory,
    play as unknown as PlayConsoleVersionService,
  );
  return { service, upsert, play };
}

const dto: AppRoadblocksConfigDto = {
  android: {
    minVersion: '1.4.2',
    message: 'Please update the Fenzit app to continue.',
    storeUrl: 'https://play.google.com/store/apps/details?id=com.fenzit',
  },
  ios: {
    minVersion: '1.0.0',
    message: 'Please update the Fenzit app to continue.',
    storeUrl: 'https://apps.apple.com/app/id0000000000',
  },
  support: { email: 'help@fenzit.com', phone: '+919999900000' },
};

describe('AdminConfigService — stored config failures', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('maps a stored-config read failure to a 500 and logs it', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service, play } = makeService({ readError: { code: '08006' } });

    const error = await service.getAppRoadblocks().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to read the roadblock config',
    });
    expect(logger).toHaveBeenCalledWith('Failed to read roadblock config:', {
      error: { code: '08006' },
    });
    expect(play.latestLiveAndroidVersion).not.toHaveBeenCalled();
  });

  it('maps an upsert failure to a 500 and logs it', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service, upsert } = makeService({
      upsertError: { code: '08006' },
    });
    const changed = {
      ...dto,
      ios: { ...dto.ios, minVersion: '1.0.1' },
    };

    const error = await service
      .saveAppRoadblocks('admin-1', changed)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to save the roadblock config',
    });
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(logger).toHaveBeenCalledWith('Failed to save roadblock config:', {
      error: { code: '08006' },
    });
  });

  it('maps a changed-values read failure to a 500 without writing', async () => {
    const { service, upsert } = makeService({ rawError: { code: '57014' } });
    const changed = {
      ...dto,
      ios: { ...dto.ios, minVersion: '1.0.1' },
    };

    const error = await service
      .saveAppRoadblocks('admin-1', changed)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to read the roadblock config',
    });
    expect(upsert).not.toHaveBeenCalled();
  });
});
