import 'reflect-metadata';
import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { InviteSmsController } from './invite-sms.controller';
import type { InviteSmsResendService } from './invite-sms/invite-sms-resend.service';

// The resend route is the invite path most used from a dev build while testing
// (spec-dev-client-sms-skip). The header is read here; a wrong parameter order
// would pass the membership id as the channel and never skip the provider.
describe('InviteSmsController — resend channel wiring', () => {
  const user: RequestUser = {
    userId: 'caller-1',
    tenantId: 'tenant-1',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'jwt',
  };

  function controller(resend: jest.Mock) {
    return new InviteSmsController({
      resend,
    } as unknown as InviteSmsResendService);
  }

  it('passes the X-Client-Channel value through to the resend service', async () => {
    const resend = jest
      .fn()
      .mockResolvedValue({ sms_status: 'skipped_dev_client' });
    const c = controller(resend);

    await expect(c.resendInviteSms(user, 'member-1', 'dev')).resolves.toEqual({
      sms_status: 'skipped_dev_client',
    });
    expect(resend).toHaveBeenCalledWith(user, 'member-1', 'dev');
  });

  it('passes an absent header as undefined, so a release client resends as today', async () => {
    const resend = jest.fn().mockResolvedValue({ sms_status: 'sent' });
    const c = controller(resend);

    await c.resendInviteSms(user, 'member-1', undefined);

    expect(resend).toHaveBeenCalledWith(user, 'member-1', undefined);
  });
});
