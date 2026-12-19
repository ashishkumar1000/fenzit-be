import { UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { OtpSession } from './otp-session-store';
import { ErrorCode } from '../common/enums/error-code.enum';

const OTP_HASH = bcrypt.hashSync('1234', 4);
const NOW = 1_800_000_000_000;

function session(expiresAt: number): OtpSession {
  return {
    countryCode: '+91',
    phoneNumber: '9876543210',
    otpHash: OTP_HASH,
    attempts: 0,
    locked: false,
    expiresAt,
  };
}

describe('AuthService.checkOtpCode — wrong guesses keep the remaining TTL', () => {
  let store: {
    get: jest.Mock;
    set: jest.Mock;
    delete: jest.Mock;
    increment: jest.Mock;
  };
  let service: AuthService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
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
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('persists the session with its remaining 90 seconds, never resetting to OTP_TTL_SECONDS', async () => {
    const live = session(NOW + 90_000);
    store.get.mockResolvedValue(live);

    const error = await service
      .checkOtpCode('session-1', '0000', false)
      .catch((e: UnauthorizedException) => e);

    expect(error).toBeInstanceOf(UnauthorizedException);
    expect((error as UnauthorizedException).getResponse()).toMatchObject({
      error_code: ErrorCode.INVALID_OTP,
    });
    expect(live.attempts).toBe(1);
    expect(store.set).toHaveBeenCalledTimes(1);
    expect(store.set).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ attempts: 1, locked: false }),
      90,
    );
    expect(store.set.mock.calls[0][2]).not.toBe(300);
  });

  it('clamps a sub-second remaining lifetime to 1 second', async () => {
    const live = session(NOW + 400);
    store.get.mockResolvedValue(live);

    await expect(
      service.checkOtpCode('session-1', '0000', false),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(live.attempts).toBe(1);
    expect(store.set).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ attempts: 1 }),
      1,
    );
  });

  it('clamps an already-expired session window to 1 second on a wrong guess', async () => {
    const live = session(NOW - 5_000);
    store.get.mockResolvedValue(live);

    await expect(
      service.checkOtpCode('session-1', '0000', false),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(store.set).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({ attempts: 1 }),
      1,
    );
  });
});
