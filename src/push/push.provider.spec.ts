import type { ConfigService } from '@nestjs/config';
import { FcmPushSender } from './fcm-push-sender';
import { NoopPushSender } from './noop-push-sender';
import { createPushSender, resolvePushProviderKey } from './push.provider';

function config(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
}

describe('push provider registry', () => {
  afterEach(() => jest.restoreAllMocks());

  it('defaults to noop in every environment', () => {
    expect(resolvePushProviderKey(config({}))).toBe('noop');
  });

  it('returns the configured provider key', () => {
    expect(
      resolvePushProviderKey(config({ PUSH_DELIVERY_PROVIDER: 'fcm' })),
    ).toBe('fcm');
  });

  it('creates the noop sender by default', async () => {
    await expect(createPushSender(config({}))).resolves.toBeInstanceOf(
      NoopPushSender,
    );
  });

  it('refuses an unknown provider key at boot', async () => {
    await expect(
      createPushSender(config({ PUSH_DELIVERY_PROVIDER: 'carrier-pigeon' })),
    ).rejects.toThrow('Unknown PUSH_DELIVERY_PROVIDER: carrier-pigeon');
  });

  it('refuses fcm when GOOGLE_APPLICATION_CREDENTIALS is not set', async () => {
    await expect(
      createPushSender(config({ PUSH_DELIVERY_PROVIDER: 'fcm' })),
    ).rejects.toThrow('GOOGLE_APPLICATION_CREDENTIALS is not set');
  });

  it('creates and initialises the fcm sender when credentials are configured', async () => {
    const initSpy = jest
      .spyOn(FcmPushSender.prototype, 'init')
      .mockResolvedValue(undefined);

    const sender = await createPushSender(
      config({
        PUSH_DELIVERY_PROVIDER: 'fcm',
        GOOGLE_APPLICATION_CREDENTIALS: '/run/secrets/fcm.json',
      }),
    );

    expect(sender).toBeInstanceOf(FcmPushSender);
    expect(initSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects createPushSender when fcm init fails, so a bad credential fails boot', async () => {
    const initSpy = jest
      .spyOn(FcmPushSender.prototype, 'init')
      .mockRejectedValue(new Error('bad credential'));

    await expect(
      createPushSender(
        config({
          PUSH_DELIVERY_PROVIDER: 'fcm',
          GOOGLE_APPLICATION_CREDENTIALS: '/run/secrets/fcm.json',
        }),
      ),
    ).rejects.toThrow('bad credential');
    expect(initSpy).toHaveBeenCalledTimes(1);
  });
});
