import 'reflect-metadata';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { ANY_MEMBER_KEY } from '../common/decorators/any-member.decorator';
import { CAN_KEY } from '../common/decorators/can.decorator';

describe('AuthController — realtime-token route', () => {
  const user: RequestUser = {
    userId: '550e8400-e29b-41d4-a716-446655440000',
    tenantId: 'tenant-uuid',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'login-jwt',
  };

  it('delegates to AuthService.mintRealtimeToken and returns its result', async () => {
    const minted = {
      token: 'realtime-jwt',
      expiresAt: '2026-09-09T20:00:00.000Z',
    };
    const authService = {
      mintRealtimeToken: jest.fn().mockResolvedValue(minted),
    } as unknown as AuthService;

    const controller = new AuthController(authService, {} as never);

    await expect(controller.realtimeToken(user)).resolves.toBe(minted);
    expect(authService.mintRealtimeToken).toHaveBeenCalledWith(user);
  });

  it('is open to any signed-in person — but the mint route must never accept a Realtime token back (self-renewal)', () => {
    const anyMember = Reflect.getMetadata(
      ANY_MEMBER_KEY,
      AuthController.prototype.realtimeToken,
    ) as boolean | undefined;
    const can = Reflect.getMetadata(
      CAN_KEY,
      AuthController.prototype.realtimeToken,
    ) as string[] | undefined;

    expect(anyMember).toBe(true);
    // No permission gate to narrow it: the guard rejects non-login tokens.
    expect(can).toBeUndefined();
  });
});

// The dev-client skip rides a request header (spec-dev-client-sms-skip). The
// controller is where the header is read; a wrong parameter order here would
// silently pass the body as the channel and never skip anything.
describe('AuthController — dev-client channel wiring', () => {
  const user: RequestUser = {
    userId: '550e8400-e29b-41d4-a716-446655440000',
    tenantId: 'tenant-uuid',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'login-jwt',
  };

  const dto = {
    countryCode: '+91',
    phoneNumber: '9876543210',
    name: 'Ravi Kumar',
  };

  function controller(authService: Partial<AuthService>) {
    return new AuthController(
      authService as AuthService,
      {} as never,
      {} as never,
    );
  }

  it('passes the X-Client-Channel value from otp/send to the service', async () => {
    const sendOtp = jest.fn().mockResolvedValue({ otp_session_id: 's' });
    const c = controller({ sendOtp });

    await c.sendOtp(dto, 'dev');

    expect(sendOtp).toHaveBeenCalledWith(dto, 'dev');
  });

  it('passes an absent header as undefined, so a release client sends as today', async () => {
    const sendOtp = jest.fn().mockResolvedValue({ otp_session_id: 's' });
    const c = controller({ sendOtp });

    await c.sendOtp(dto, undefined);

    expect(sendOtp).toHaveBeenCalledWith(dto, undefined);
  });

  it('passes the X-Client-Channel value from invite to the service', async () => {
    const inviteMember = jest.fn().mockResolvedValue({ invite_id: 'i' });
    const c = controller({ inviteMember });

    await c.inviteMember(user, dto, 'dev');

    expect(inviteMember).toHaveBeenCalledWith(user, dto, 'dev');
  });
});
