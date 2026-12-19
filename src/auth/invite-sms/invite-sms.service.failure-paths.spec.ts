import { SmsDeliveryError } from '../sms-delivery.provider';
import { InviteSmsService, InviteSmsRequest } from './invite-sms.service';

jest.mock('../../common/constants/sms-templates', () => {
  const actual = jest.requireActual<
    typeof import('../../common/constants/sms-templates')
  >('../../common/constants/sms-templates');
  return {
    ...actual,
    SMS_TEMPLATES: { ...actual.SMS_TEMPLATES, 'T-INVITE': 'DLT-TEST-ID' },
  };
});

const HASH_KEY = 'k'.repeat(40);
const REQUEST: InviteSmsRequest = {
  tenantId: 'tenant-1',
  membershipUserId: 'member-1',
  countryCode: '+91',
  phoneNumber: '9876543210',
  name: 'Ravi Kumar',
};

interface Options {
  membership?: { data: unknown; error: unknown };
  company?: { data: unknown; error: unknown };
  audit?: { error: unknown };
  release?: { error: unknown };
  send?: jest.Mock;
}

function harness(opts: Options = {}) {
  const send = opts.send ?? jest.fn().mockResolvedValue(undefined);
  const rpc = jest.fn().mockResolvedValue({ data: 'counter-1', error: null });
  const auditInsert = jest
    .fn()
    .mockResolvedValue(opts.audit ?? { error: null });
  const counterDeleteEq = jest
    .fn()
    .mockResolvedValue(opts.release ?? { error: null });

  const admin = {
    rpc,
    from: jest.fn((table: string) => {
      if (table === 'memberships') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () =>
                  opts.membership ?? {
                    data: { status: 'invited' },
                    error: null,
                  },
              }),
            }),
          }),
        };
      }
      if (table === 'tenants') {
        return {
          select: () => ({
            eq: () => ({
              single: async () =>
                opts.company ?? {
                  data: { company_name: 'Jobzo Services' },
                  error: null,
                },
            }),
          }),
        };
      }
      if (table === 'invite_sms_audit') return { insert: auditInsert };
      if (table === 'invite_sms_counter') {
        return { delete: () => ({ eq: counterDeleteEq }) };
      }
      throw new Error(`unexpected table ${table}`);
    }),
  };
  const config = { getOrThrow: jest.fn().mockReturnValue(HASH_KEY) };
  const service = new InviteSmsService(
    { send },
    { createAdmin: jest.fn().mockReturnValue(admin) } as never,
    config as never,
  );
  return { service, send, rpc, auditInsert, counterDeleteEq, config };
}

describe('InviteSmsService failure paths', () => {
  it('returns failed and audits without sending when the pending-status read errors', async () => {
    const h = harness({
      membership: { data: null, error: { message: 'db down' } },
    });

    await expect(h.service.sendInviteSms(REQUEST)).resolves.toBe('failed');

    expect(h.send).not.toHaveBeenCalled();
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.counterDeleteEq).not.toHaveBeenCalled();
    expect(h.auditInsert).toHaveBeenCalledTimes(1);
    expect(h.auditInsert.mock.calls[0][0]).toMatchObject({
      outcome: 'failed',
      phone_masked: '+91 ******3210',
    });
    expect(h.config.getOrThrow).not.toHaveBeenCalled();
  });

  it.each([
    ['a database error', { data: null, error: { message: 'db down' } }],
    ['a non-string company name', { data: { company_name: 42 }, error: null }],
  ])(
    'returns failed before reserving a slot when the company lookup returns %s',
    async (_label, company) => {
      const h = harness({ company });

      await expect(h.service.sendInviteSms(REQUEST)).resolves.toBe('failed');

      expect(h.send).not.toHaveBeenCalled();
      expect(h.rpc).not.toHaveBeenCalled();
      expect(h.counterDeleteEq).not.toHaveBeenCalled();
      expect(h.auditInsert.mock.calls[0][0]).toMatchObject({
        outcome: 'failed',
      });
    },
  );

  it('keeps a delivered status when the audit insert returns an error object', async () => {
    const h = harness({ audit: { error: { message: 'audit down' } } });

    await expect(h.service.sendInviteSms(REQUEST)).resolves.toBe('sent');

    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.auditInsert).toHaveBeenCalledTimes(1);
    expect(h.auditInsert.mock.calls[0][0]).toMatchObject({
      outcome: 'sent',
    });
  });

  it('still returns failed (and audits) when releasing the slot errors', async () => {
    const send = jest
      .fn()
      .mockRejectedValue(new SmsDeliveryError('vendor rejected', 'rejected'));
    const h = harness({
      send,
      release: { error: { message: 'delete failed' } },
    });

    await expect(h.service.sendInviteSms(REQUEST)).resolves.toBe('failed');

    expect(h.counterDeleteEq).toHaveBeenCalledWith('id', 'counter-1');
    expect(h.auditInsert).toHaveBeenCalledTimes(1);
    expect(h.auditInsert.mock.calls[0][0]).toMatchObject({
      outcome: 'failed',
    });
  });
});
