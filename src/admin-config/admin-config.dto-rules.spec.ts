import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  AppBehaviourDto,
  AppRoadblocksConfigDto,
} from './dto/app-roadblocks-config.dto';

const MSG = 'Please update the Fenzit app to continue.';
const PLAY = 'https://play.google.com/store/apps/details?id=com.fenzit';
const IOS = 'https://apps.apple.com/app/id0000000000';

/** A valid roadblock body. Tests mutate a copy to break one rule at a time. */
function fullDto(
  mutate?: (d: AppRoadblocksConfigDto) => void,
): AppRoadblocksConfigDto {
  const d: AppRoadblocksConfigDto = {
    android: { minVersion: '1.4.2', message: MSG, storeUrl: PLAY },
    ios: { minVersion: '1.0.0', message: MSG, storeUrl: IOS },
    support: { email: 'help@fenzit.com', phone: '+919999900000' },
    app: { maintenanceBanner: '', apiTimeoutMs: 30000 },
  };
  mutate?.(d);
  return d;
}

/** Top-level and nested property names that failed a rule. */
async function dtoFails(plain: object): Promise<string[]> {
  const errs = await validate(plainToInstance(AppRoadblocksConfigDto, plain));
  return errs.flatMap((e) => [
    ...(e.constraints ? [e.property] : []),
    ...(e.children ?? []).flatMap((c) =>
      c.constraints ? [`${e.property}.${c.property}`] : [],
    ),
  ]);
}

const behaviourFails = async (
  maintenanceBanner: unknown,
  apiTimeoutMs: unknown,
) =>
  (
    await validate(
      plainToInstance(AppBehaviourDto, { maintenanceBanner, apiTimeoutMs }),
    )
  ).map((e) => e.property);

describe('AdminConfig DTO rules (epic 28)', () => {
  describe('AppBehaviourDto rules', () => {
    it('accepts an empty or 200-character banner and rejects 201', async () => {
      expect(await behaviourFails('', 30000)).toEqual([]);
      expect(await behaviourFails('a'.repeat(200), 30000)).not.toContain(
        'maintenanceBanner',
      );
      expect(await behaviourFails('a'.repeat(201), 30000)).toContain(
        'maintenanceBanner',
      );
    });

    it.each(['Down <b>now</b>', 'Line one\nLine two'])(
      'rejects banner %j (no < or newline)',
      async (banner) => {
        expect(await behaviourFails(banner, 30000)).toContain(
          'maintenanceBanner',
        );
      },
    );

    it.each<[number | string, boolean]>([
      [4999, false],
      [120001, false],
      [5000, true],
      [120000, true],
      ['30000', false],
    ])(
      'timeout %p valid=%p (5000 to 120000 inclusive, int only)',
      async (ms, valid) => {
        expect((await behaviourFails('', ms)).includes('apiTimeoutMs')).toBe(
          !valid,
        );
      },
    );
  });

  describe('store URL host rule', () => {
    it.each([
      ['another host', 'https://example.com/app'],
      ['the iOS store', IOS],
      ['plain http', 'http://play.google.com/store/apps/details?id=com.fenzit'],
      ['a lookalike host', 'https://play.google.com.evil.example/x'],
    ])('rejects an Android store URL on %s', async (_n, storeUrl) => {
      expect(
        await dtoFails(fullDto((d) => (d.android.storeUrl = storeUrl))),
      ).toContain('android.storeUrl');
    });

    it('accepts a Play store URL and a body without the app block', async () => {
      const noApp = { ...fullDto(), app: undefined };

      expect(await dtoFails(fullDto())).not.toContain('android.storeUrl');
      expect(await dtoFails(noApp)).toEqual([]);
    });
  });

  describe('iOS store URL host rule', () => {
    it('accepts an App Store link', async () => {
      expect(await dtoFails(fullDto())).not.toContain('ios.storeUrl');
    });

    it.each([
      ['a Play store link', PLAY],
      ['a lookalike host', 'https://apps.apple.com.evil.example/x'],
      ['plain http', 'http://apps.apple.com/app/id0000000000'],
    ])('rejects an iOS store URL on %s', async (_n, storeUrl) => {
      expect(
        await dtoFails(fullDto((d) => (d.ios.storeUrl = storeUrl))),
      ).toContain('ios.storeUrl');
    });
  });
});
