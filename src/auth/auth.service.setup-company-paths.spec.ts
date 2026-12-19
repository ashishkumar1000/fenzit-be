import {
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { OtpSessionStore } from './otp-session-store';
import { SmsDeliveryProvider } from './sms-delivery.provider';
import { InviteSmsService } from './invite-sms/invite-sms.service';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { JwtService } from '@nestjs/jwt';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { SetupCompanyDto } from './dto/setup-company.dto';

const TENANT_ROW = {
  id: 'tenant-1',
  created_by: 'staff-1',
  company_name: 'Jobzo Services',
  gstin: '29ABCDE1234F1Z5',
  address: '12 MG Road',
  state_code: 'KA',
  upi_vpa: 'jobzo@upi',
  created_at: '2026-06-20T00:00:00Z',
  updated_at: '2026-06-21T00:00:00Z',
};

describe('AuthService setupCompany paths', () => {
  let service: AuthService;
  let factory: { create: jest.Mock; createAdmin: jest.Mock };
  let jwt: { signAsync: jest.Mock };

  const staffUser: RequestUser = {
    userId: 'staff-1',
    tenantId: 'tenant-1',
    role: Role.PLATFORM_ADMIN,
    platformAdmin: true,
    rawJwt: 'staff-jwt',
  };
  const ownerUser: RequestUser = {
    userId: 'owner-1',
    tenantId: null,
    role: null,
    platformAdmin: false,
    rawJwt: 'owner-jwt',
  };

  beforeEach(() => {
    factory = { create: jest.fn(), createAdmin: jest.fn() };
    jwt = { signAsync: jest.fn().mockResolvedValue('fresh-jwt') };
    service = new AuthService(
      {
        set: jest.fn(),
        get: jest.fn(),
        delete: jest.fn(),
        increment: jest.fn(),
      } as unknown as OtpSessionStore,
      { send: jest.fn() } as unknown as SmsDeliveryProvider,
      factory as unknown as SupabaseClientFactory,
      jwt as unknown as JwtService,
      { sendInviteSms: jest.fn() } as unknown as InviteSmsService,
      { withTransaction: jest.fn() } as unknown as PgPoolFactory,
    );
  });

  function staffAdmin(result: { data: unknown; error: unknown }) {
    const maybeSingle = jest.fn().mockResolvedValue(result);
    const select = jest.fn(() => ({ maybeSingle }));
    const eq = jest.fn(() => ({ select }));
    const update = jest.fn(() => ({ eq }));
    const admin = {
      from: jest.fn(() => ({ update })),
      rpc: jest.fn(),
    };
    return { admin, update, eq, select, maybeSingle };
  }

  it('refuses a platform admin setup without X-Company-Id', async () => {
    const admin = { from: jest.fn(), rpc: jest.fn() };
    factory.createAdmin.mockReturnValue(admin as never);
    const dto: SetupCompanyDto = {
      companyName: 'Jobzo Services',
      stateCode: 'KA',
    };

    const error = await service
      .setupCompany({ ...staffUser, tenantId: null }, dto)
      .catch((e: BadRequestException) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getStatus()).toBe(400);
    expect((error as BadRequestException).getResponse()).toMatchObject({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'Name the company with the X-Company-Id header',
    });
    expect(admin.from).not.toHaveBeenCalled();
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(jwt.signAsync).not.toHaveBeenCalled();
  });

  it('updates only the required fields for staff and maps the tenant response', async () => {
    const db = staffAdmin({ data: TENANT_ROW, error: null });
    factory.createAdmin.mockReturnValue(db.admin as never);
    const dto: SetupCompanyDto = {
      companyName: 'Jobzo Services',
      stateCode: 'KA',
    };

    const result = await service.setupCompany(staffUser, dto);

    expect(db.update).toHaveBeenCalledWith({
      company_name: 'Jobzo Services',
      state_code: 'KA',
      updated_at: expect.any(String),
    });
    expect(db.eq).toHaveBeenCalledWith('id', 'tenant-1');
    expect(db.admin.from).toHaveBeenCalledWith('tenants');
    expect(db.admin.rpc).not.toHaveBeenCalled();
    expect(result).toEqual({
      tenant: {
        id: 'tenant-1',
        createdBy: 'staff-1',
        companyName: 'Jobzo Services',
        gstin: '29ABCDE1234F1Z5',
        address: '12 MG Road',
        stateCode: 'KA',
        upiVpa: 'jobzo@upi',
        createdAt: '2026-06-20T00:00:00Z',
        updatedAt: '2026-06-21T00:00:00Z',
      },
      created: false,
      token: 'fresh-jwt',
    });
    expect(jwt.signAsync).toHaveBeenCalledWith({
      sub: 'staff-1',
      typ: 'access',
    });
  });

  it('maps optional gstin/address/upiVpa only when sent', async () => {
    const db = staffAdmin({ data: TENANT_ROW, error: null });
    factory.createAdmin.mockReturnValue(db.admin as never);
    const dto: SetupCompanyDto = {
      companyName: 'Jobzo Services',
      stateCode: 'KA',
      gstin: '29ABCDE1234F1Z5',
      address: '12 MG Road',
      upiVpa: 'jobzo@upi',
    };

    await service.setupCompany(staffUser, dto);

    expect(db.update).toHaveBeenCalledWith({
      company_name: 'Jobzo Services',
      state_code: 'KA',
      gstin: '29ABCDE1234F1Z5',
      address: '12 MG Road',
      upi_vpa: 'jobzo@upi',
      updated_at: expect.any(String),
    });
  });

  it('maps a staff company update error to a structured 500', async () => {
    const db = staffAdmin({ data: null, error: { message: 'db down' } });
    factory.createAdmin.mockReturnValue(db.admin as never);

    const error = await service
      .setupCompany(staffUser, { companyName: 'Jobzo', stateCode: 'KA' })
      .catch((e: InternalServerErrorException) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getStatus()).toBe(500);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to update the company',
      },
    );
    expect(jwt.signAsync).not.toHaveBeenCalled();
  });

  it('answers 404 RESOURCE_NOT_FOUND when the staff company row is missing', async () => {
    const db = staffAdmin({ data: null, error: null });
    factory.createAdmin.mockReturnValue(db.admin as never);

    const error = await service
      .setupCompany(staffUser, { companyName: 'Jobzo', stateCode: 'KA' })
      .catch((e: NotFoundException) => e);

    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getStatus()).toBe(404);
    expect((error as NotFoundException).getResponse()).toMatchObject({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'Company not found',
    });
    expect(jwt.signAsync).not.toHaveBeenCalled();
  });

  it('fails the owner setup with a structured 500 when the validity write fails', async () => {
    const rpc = jest.fn().mockResolvedValue({
      data: [{ id: 'tenant-1', inserted: true }],
      error: null,
    });
    const upsert = jest.fn().mockResolvedValue({ error: null });
    const is = jest.fn().mockResolvedValue({ error: { message: 'db down' } });
    const update = jest.fn(() => ({
      eq: jest.fn(() => ({ is })),
    }));
    const from = jest.fn((table: string) => {
      if (table === 'leave_types') return { upsert };
      if (table === 'tenants') return { update };
      if (table === 'users') return { update: jest.fn() };
      throw new Error(`unexpected table ${table}`);
    });
    factory.createAdmin.mockReturnValue({ rpc, from } as never);

    const error = await service
      .setupCompany(ownerUser, { companyName: 'Jobzo', stateCode: 'KA' })
      .catch((e: InternalServerErrorException) => e);

    expect(rpc).toHaveBeenCalledWith(
      'setup_tenant_for_owner',
      expect.objectContaining({ p_user_id: 'owner-1' }),
    );
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(is).toHaveBeenCalledWith('validity_until', null);
    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getStatus()).toBe(500);
    expect((error as InternalServerErrorException).getResponse()).toMatchObject(
      {
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to set up company',
      },
    );
    expect(jwt.signAsync).not.toHaveBeenCalled();
  });
});
