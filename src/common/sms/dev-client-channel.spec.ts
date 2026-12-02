/**
 * The dev-client SMS gate (spec-dev-client-sms-skip).
 *
 * Tested as the requirement reads: the provider is skipped only while the
 * pre-release flag is ON and the header says exactly `dev`. Every other state
 * — absent header, flag off, unknown value, a stale header after go-live —
 * must behave exactly as production does, because the go-live flip is the only
 * switch that removes this.
 */
import {
  CLIENT_CHANNEL_HEADER,
  DEV_CLIENT_CHANNEL,
  preReleaseDevEnabled,
  shouldSkipSmsForDevClient,
} from './dev-client-channel';

const prevFlag = process.env['OTP_DEV_ECHO'];

function withFlag(value: string | undefined, work: () => void): void {
  if (value === undefined) delete process.env['OTP_DEV_ECHO'];
  else process.env['OTP_DEV_ECHO'] = value;
  try {
    work();
  } finally {
    if (prevFlag === undefined) delete process.env['OTP_DEV_ECHO'];
    else process.env['OTP_DEV_ECHO'] = prevFlag;
  }
}

afterAll(() => {
  if (prevFlag === undefined) delete process.env['OTP_DEV_ECHO'];
  else process.env['OTP_DEV_ECHO'] = prevFlag;
});

describe('CLIENT_CHANNEL_HEADER', () => {
  it('is the lower-case wire name the controllers, CORS and both clients agree on', () => {
    // Pinned on purpose: the web client and the app send `X-Client-Channel`,
    // the decorator and CORS list this constant, and a rename on one side
    // alone would silently turn the skip off (or break the preflight).
    expect(CLIENT_CHANNEL_HEADER).toBe('x-client-channel');
    expect(DEV_CLIENT_CHANNEL).toBe('dev');
  });
});

describe('preReleaseDevEnabled', () => {
  it.each([
    ['exactly true', 'true', true],
    ['with surrounding whitespace', ' true ', true],
    ['uppercase TRUE', 'TRUE', false],
    ['false', 'false', false],
    ['one', '1', false],
    ['empty', '', false],
  ])('%s → %s', (_label, value, expected) => {
    withFlag(value, () => {
      expect(preReleaseDevEnabled()).toBe(expected);
    });
  });

  it('is off when the flag is unset (the go-live state)', () => {
    withFlag(undefined, () => {
      expect(preReleaseDevEnabled()).toBe(false);
    });
  });
});

describe('shouldSkipSmsForDevClient — flag on', () => {
  it.each([
    ['dev', 'dev'],
    ['a padded value', ' dev '],
    ['a trailing newline', 'dev\n'],
  ])('skips for %s', (_label, value) => {
    withFlag('true', () => {
      expect(shouldSkipSmsForDevClient(value)).toBe(true);
    });
  });

  // Only the exact marker counts: a typo or a client that sends its own name
  // must never suppress a real message.
  it.each([
    ['uppercase DEV', 'DEV'],
    ['a near miss', 'devtools'],
    ['a longer value', 'dev-build'],
    ['a comma list', 'dev,web'],
    ['only whitespace', '   '],
    ['empty string', ''],
    ['undefined', undefined],
    ['null', null],
  ])('sends as today for %s', (_label, value) => {
    withFlag('true', () => {
      expect(shouldSkipSmsForDevClient(value)).toBe(false);
    });
  });
});

describe('shouldSkipSmsForDevClient — flag off', () => {
  it.each([
    ['unset', undefined],
    ['false', 'false'],
    ['an upper-case TRUE', 'TRUE'],
  ])('a `dev` header changes nothing when the flag is %s', (_label, flag) => {
    withFlag(flag, () => {
      expect(shouldSkipSmsForDevClient('dev')).toBe(false);
    });
  });

  it('a stale dev header after go-live sends real SMS again', () => {
    // The whole point of riding OTP_DEV_ECHO: the flip that removes the master
    // code and the email shortcut removes this skip in the same deploy.
    withFlag(undefined, () => {
      expect(shouldSkipSmsForDevClient('dev')).toBe(false);
    });
  });
});
