import { UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { OtpSession } from './otp-session-store';
import { ErrorCode } from '../common/enums/error-code.enum';

const OTP_HASH = bcrypt.hashSync('1234', 4);

function session(overrides: Partial<OtpSession> = {}): OtpSession {
  return {
    countryCode: '+91',
    phoneNumber: '9876543210',
    otpHash: OTP_HASH,
    attempts: 0,
    locked: false,
    expiresAt: Date.now() + 300_000,
    ...overrides,
  };
}

describe('AuthService.checkOtpCode — account deletion never accepts the master OTP', () => {
  const previousEcho = process.env['OTP_DEV_ECHO'];
  let store: {
    get: jest.Mock;
    set: jest.Mock;
    delete: jest.Mock;
    increment: jest.Mock;
  };
  let service: AuthService;

  beforeEach(() => {
    process.env['OTP_DEV_ECHO'] = 'true';
    store = {
      get: jest.fn(),
      set: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn(),
      increment: jest.fn(),
    };
    service = new AuthService(
      store as never,
      { send: jest.fn() } as never,
      { create: jest.fn(), createAdmin: jest.fn() } as never,
      { signAsync: jest.fn() } as never,
      { sendInviteSms: jest.fn() } as never,
      { withTransaction: jest.fn() } as never,
    );
  });

  afterEach(() => {
    if (previousEcho === undefined) delete process.env['OTP_DEV_ECHO'];
    else process.env['OTP_DEV_ECHO'] = previousEcho;
    jest.restoreAllMocks();
  });

  it('rejects the master code 1039 with INVALID_OTP when the deletion path passes allowPreReleaseMaster=false', async () => {
    const live = session();
    store.get.mockResolvedValue(live);

    const error = await service
      .checkOtpCode('session-1', '1039', false)
      .catch((e: UnauthorizedException) => e);

    expect(error).toBeInstanceOf(UnauthorizedException);
    expect((error as UnauthorizedException).getStatus()).toBe(401);
    expect((error as UnauthorizedException).getResponse()).toMatchObject({
      error_code: ErrorCode.INVALID_OTP,
      message: 'Invalid OTP code',
    });
    // Counted exactly like any other wrong guess, not treated as a valid code.
    expect(live.attempts).toBe(1);
    expect(live.locked).toBe(false);
    expect(store.set).toHaveBeenCalledTimes(1);
    expect(store.set.mock.calls[0][0]).toBe('session-1');
    expect(store.set.mock.calls[0][1]).toMatchObject({
      attempts: 1,
      locked: false,
    });
  });

  it('still verifies a real code when allowPreReleaseMaster=false', async () => {
    const live = session();
    store.get.mockResolvedValue(live);

    await expect(
      service.checkOtpCode('session-1', '1234', false),
    ).resolves.toBe(live);
    expect(store.set).not.toHaveBeenCalled();
  });
});
