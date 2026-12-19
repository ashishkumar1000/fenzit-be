import {
  BadRequestException,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AuthService, UserIdentityRow } from './auth.service';
import { OtpSession, OtpSessionStore } from './otp-session-store';
import { SmsDeliveryProvider } from './sms-delivery.provider';
import { InviteSmsService } from './invite-sms/invite-sms.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { JwtService } from '@nestjs/jwt';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';

function queryChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ['select', 'eq', 'neq', 'in']) {
    chain[m] = jest.fn(() => chain);
  }
  chain['maybeSingle'] = jest.fn().mockResolvedValue(result);
  chain['single'] = jest.fn().mockResolvedValue(result);
  return chain;
}

const userRow = (over: Partial<UserIdentityRow> = {}): UserIdentityRow => ({
  id: '550e8400-e29b-41d4-a716-446655440000',
  country_code: '+91',
  phone_number: '9876543210',
  name: null,
  platform_admin: false,
  disabled: false,
  ...over,
});

describe('AuthService login edge paths', () => {
  let service: AuthService;
  let otpStore: {
    set: jest.Mock;
    get: jest.Mock;
    delete: jest.Mock;
    increment: jest.Mock;
  };
  let sms: { send: jest.Mock };
  let factory: { create: jest.Mock; createAdmin: jest.Mock };
  let jwt: { signAsync: jest.Mock };
  let inviteSms: { sendInviteSms: jest.Mock };
  let pgPool: { withTransaction: jest.Mock };
  let otpHash: string;

  beforeAll(async () => {
    otpHash = await bcrypt.hash('1234', 4);
  });

  beforeEach(() => {
    otpStore = {
      set: jest.fn(),
      get: jest.fn(),
      delete: jest.fn().mockResolvedValue(undefined),
      increment: jest.fn(),
    };
    sms = { send: jest.fn() };
    factory = { create: jest.fn(), createAdmin: jest.fn() };
    jwt = { signAsync: jest.fn() };
    inviteSms = { sendInviteSms: jest.fn().mockResolvedValue('sent') };
    pgPool = { withTransaction: jest.fn() };
    service = new AuthService(
      otpStore as unknown as OtpSessionStore,
      sms as unknown as SmsDeliveryProvider,
      factory as unknown as SupabaseClientFactory,
      jwt as unknown as JwtService,
      inviteSms as unknown as InviteSmsService,
      pgPool as unknown as PgPoolFactory,
    );
  });

  it('endOtpSession deletes the OTP session from the store', async () => {
    await expect(service.endOtpSession('session-1')).resolves.toBeUndefined();
    expect(otpStore.delete).toHaveBeenCalledWith('session-1');
  });

  describe('issueLogin', () => {
    it('refuses a disabled user with the generic 401 before reading memberships', async () => {
      const admin = { from: jest.fn() };

      const error = await service
        .issueLogin(userRow({ disabled: true }), admin as never)
        .catch((e: UnauthorizedException) => e);

      expect(error).toBeInstanceOf(UnauthorizedException);
      expect((error as UnauthorizedException).getStatus()).toBe(401);
      expect((error as UnauthorizedException).getResponse()).toMatchObject({
        error_code: ErrorCode.UNAUTHORIZED,
        message: 'We could not sign you in right now.',
      });
      expect(admin.from).not.toHaveBeenCalled();
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });

    it('activates a live membership and returns the login result with a fresh token', async () => {
      const user = userRow({ name: 'Ravi Kumar', id: 'u-1' });
      const users = queryChain({
        data: { platform_admin: false },
        error: null,
      });
      const memberships = queryChain({
        data: { tenant_id: 'tenant-1', role: 'employee', status: 'active' },
        error: null,
      });
      const admin = {
        from: jest.fn((table: string) =>
          table === 'users' ? users : memberships,
        ),
      };
      jwt.signAsync.mockResolvedValueOnce('jwt-1');

      const result = await service.issueLogin(user, admin as never);

      expect(result).toEqual({
        token: 'jwt-1',
        user: {
          userId: 'u-1',
          tenantId: 'tenant-1',
          role: Role.EMPLOYEE,
          name: 'Ravi Kumar',
          platformAdmin: false,
          formerMember: false,
        },
      });
      expect(jwt.signAsync).toHaveBeenCalledWith({ sub: 'u-1', typ: 'access' });
    });

    it('maps a membership read error to a structured 500 and signs no token', async () => {
      const users = queryChain({
        data: { platform_admin: false },
        error: null,
      });
      const memberships = queryChain({
        data: null,
        error: { message: 'db down' },
      });
      const admin = {
        from: jest.fn((table: string) =>
          table === 'users' ? users : memberships,
        ),
      };

      const error = await service
        .issueLogin(userRow(), admin as never)
        .catch((e: InternalServerErrorException) => e);

      expect(error).toBeInstanceOf(InternalServerErrorException);
      expect((error as InternalServerErrorException).getStatus()).toBe(500);
      expect(
        (error as InternalServerErrorException).getResponse(),
      ).toMatchObject({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to sign in',
      });
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });
  });

  describe('verifyOtp — first sign-in user creation', () => {
    async function arrangeSession(): Promise<void> {
      const session: OtpSession = {
        countryCode: '+91',
        phoneNumber: '9876543210',
        otpHash,
        attempts: 0,
        locked: false,
        expiresAt: Date.now() + 300_000,
      };
      otpStore.get.mockResolvedValue(session);
    }

    it('maps a user lookup error to a 400 retry message', async () => {
      await arrangeSession();
      const users = queryChain({
        data: null,
        error: { message: 'db down' },
      });
      factory.createAdmin.mockReturnValue({
        from: jest.fn(() => users),
      } as never);

      const error = await service
        .verifyOtp({ otpSessionId: 's-1', otpCode: '1234' })
        .catch((e: BadRequestException) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as BadRequestException).getStatus()).toBe(400);
      expect((error as BadRequestException).getResponse()).toMatchObject({
        error_code: ErrorCode.VALIDATION_ERROR,
        message:
          'We could not sign you in right now. Please try again in a few minutes.',
      });
      expect(jwt.signAsync).not.toHaveBeenCalled();
      expect(otpStore.delete).not.toHaveBeenCalled();
    });

    it('recovers from a concurrent first-login unique violation by reading the raced row', async () => {
      await arrangeSession();
      const racedUser = userRow({
        id: 'raced-user-id',
        name: 'Raced User',
        phone_number: '9876543210',
      });
      const usersRead = queryChain({ data: null, error: null });
      usersRead['maybeSingle']
        .mockResolvedValueOnce({ data: null, error: null })
        .mockResolvedValueOnce({ data: racedUser, error: null })
        .mockResolvedValueOnce({
          data: { platform_admin: false },
          error: null,
        });
      const insertSingle = jest.fn().mockResolvedValue({
        data: null,
        error: { code: '23505', message: 'duplicate key' },
      });
      const insert = jest.fn(() => ({
        select: jest.fn(() => ({ single: insertSingle })),
      }));
      const users = { ...usersRead, insert };
      const memberships = queryChain({
        data: { tenant_id: 'tenant-1', role: 'employee', status: 'active' },
        error: null,
      });
      factory.createAdmin.mockReturnValue({
        from: jest.fn((table: string) =>
          table === 'users' ? users : memberships,
        ),
      } as never);
      jwt.signAsync.mockResolvedValueOnce('raced-jwt');

      const result = await service.verifyOtp({
        otpSessionId: 's-1',
        otpCode: '1234',
      });

      expect(insert).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        token: 'raced-jwt',
        user: {
          userId: 'raced-user-id',
          tenantId: 'tenant-1',
          role: Role.EMPLOYEE,
          name: 'Raced User',
          platformAdmin: false,
          formerMember: false,
        },
      });
      expect(otpStore.delete).toHaveBeenCalledWith('s-1');
    });

    it('maps a non-23505 user insert failure to a 400 retry message', async () => {
      await arrangeSession();
      const usersRead = queryChain({ data: null, error: null });
      usersRead['maybeSingle'].mockResolvedValueOnce({
        data: null,
        error: null,
      });
      const insertSingle = jest.fn().mockResolvedValue({
        data: null,
        error: { code: 'XX000', message: 'boom', details: 'detail' },
      });
      const insert = jest.fn(() => ({
        select: jest.fn(() => ({ single: insertSingle })),
      }));
      const users = { ...usersRead, insert };
      const memberships = { from: jest.fn() };
      factory.createAdmin.mockReturnValue({
        from: jest.fn((table: string) =>
          table === 'users' ? users : memberships,
        ),
      } as never);

      await expect(
        service.verifyOtp({ otpSessionId: 's-1', otpCode: '1234' }),
      ).rejects.toMatchObject({
        status: 400,
        response: expect.objectContaining({
          error_code: ErrorCode.VALIDATION_ERROR,
        }),
      });
      expect(memberships.from).not.toHaveBeenCalled();
      expect(jwt.signAsync).not.toHaveBeenCalled();
    });
  });
});
