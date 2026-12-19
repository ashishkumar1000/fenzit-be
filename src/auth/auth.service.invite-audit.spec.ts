import { AuthService } from './auth.service';
import { inviteInTx } from './invite-core';
import { InviteSmsService } from './invite-sms/invite-sms.service';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { Role } from '../common/enums/role.enum';
import { InviteMemberDto } from './dto/invite-member.dto';

jest.mock('./invite-core', () => ({ inviteInTx: jest.fn() }));

describe('AuthService inviteMember audit failure', () => {
  it('keeps the invite and still sends SMS when write_audit_row returns an error', async () => {
    const inviteSms = { sendInviteSms: jest.fn().mockResolvedValue('sent') };
    const pgPool = {
      withTransaction: jest.fn((work: (tx: unknown) => Promise<unknown>) =>
        work({}),
      ),
    };
    const rpc = jest.fn().mockResolvedValue({
      data: null,
      error: { code: 'P0001', message: 'audit down' },
    });
    const factory = {
      createAdmin: jest.fn().mockReturnValue({ rpc, from: jest.fn() }),
    };
    const service = new AuthService(
      {
        set: jest.fn(),
        get: jest.fn(),
        delete: jest.fn(),
        increment: jest.fn(),
      } as never,
      { send: jest.fn() } as never,
      factory as never,
      { signAsync: jest.fn() } as never,
      inviteSms as unknown as InviteSmsService,
      pgPool as never,
    );
    const caller: RequestUser = {
      userId: 'owner-1',
      tenantId: 'tenant-1',
      role: Role.COMPANY_ADMIN,
      platformAdmin: false,
      rawJwt: 'jwt',
    };
    const dto: InviteMemberDto = {
      countryCode: '+91',
      phoneNumber: '9876543210',
      name: 'Ravi Kumar',
    };
    (inviteInTx as jest.Mock).mockResolvedValue({
      membershipUserId: 'member-1',
      employeeCode: 'EMP-001',
      wasReactivated: false,
    });

    const result = await service.inviteMember(caller, dto);

    expect(result).toEqual({
      invite_id: 'member-1',
      employee_code: 'EMP-001',
      sms_status: 'sent',
    });
    expect(rpc).toHaveBeenCalledWith(
      'write_audit_row',
      expect.objectContaining({
        p_actor: 'owner-1',
        p_action: 'member.invite',
        p_tenant_id: 'tenant-1',
        p_target_user: 'member-1',
      }),
    );
    expect(inviteSms.sendInviteSms).toHaveBeenCalledTimes(1);
  });
});
