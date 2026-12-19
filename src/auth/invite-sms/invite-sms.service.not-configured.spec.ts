import { InviteSmsService, InviteSmsRequest } from './invite-sms.service';

jest.mock('../../common/constants/sms-templates', () => {
  const actual = jest.requireActual<
    typeof import('../../common/constants/sms-templates')
  >('../../common/constants/sms-templates');
  return {
    ...actual,
    SMS_TEMPLATES: {
      ...actual.SMS_TEMPLATES,
      'T-INVITE': actual.INVITE_TEMPLATE_PLACEHOLDER,
    },
  };
});

const REQUEST: InviteSmsRequest = {
  tenantId: 'tenant-1',
  membershipUserId: 'member-1',
  countryCode: '+91',
  phoneNumber: '09876543210',
  name: 'Ravi Kumar',
};

describe('InviteSmsService when the invite template is a placeholder', () => {
  it('returns not_configured, audits it, and never calls the provider or cap', async () => {
    const auditInsert = jest.fn().mockResolvedValue({ error: null });
    const admin = {
      from: jest.fn((table: string) => {
        if (table === 'invite_sms_audit') return { insert: auditInsert };
        throw new Error(`unexpected table ${table}`);
      }),
      rpc: jest.fn(() => {
        throw new Error('rpc must not be called');
      }),
    };
    const send = jest.fn();
    const config = {
      getOrThrow: jest.fn(() => {
        throw new Error('hash key must not be needed');
      }),
    };
    const service = new InviteSmsService(
      { send },
      { createAdmin: jest.fn().mockReturnValue(admin) } as never,
      config as never,
    );

    await expect(service.sendInviteSms(REQUEST)).resolves.toBe(
      'not_configured',
    );

    expect(send).not.toHaveBeenCalled();
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(config.getOrThrow).not.toHaveBeenCalled();
    expect(auditInsert).toHaveBeenCalledTimes(1);
    expect(auditInsert.mock.calls[0][0]).toMatchObject({
      membership_user_id: 'member-1',
      tenant_id: 'tenant-1',
      phone_masked: '+91 ******3210',
      outcome: 'not_configured',
    });
  });
});
