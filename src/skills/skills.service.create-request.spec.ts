import {
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import type { JwtService } from '@nestjs/jwt';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import type { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { SkillsService } from './skills.service';

const owner: RequestUser = {
  userId: 'owner-uuid',
  tenantId: 'tenant-uuid',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const ownerNoTenant: RequestUser = { ...owner, tenantId: null };

function makeService(insertResult: { error: unknown }) {
  const insert = jest.fn().mockResolvedValue(insertResult);
  const from = jest.fn().mockReturnValue({ insert });
  const factory = {
    createAdmin: jest.fn(() => ({ from })),
  } as unknown as SupabaseClientFactory;
  const service = new SkillsService(factory, {} as JwtService);
  return { service, factory, from, insert };
}

describe('SkillsService.createSkillRequest', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('refuses a user with no company before touching the database', async () => {
    const { service, factory } = makeService({ error: null });

    const error = await service
      .createSkillRequest(ownerNoTenant, 'Geyser repair')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toEqual({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'Company setup required before requesting a skill',
    });
    expect(factory.createAdmin).not.toHaveBeenCalled();
  });

  it('files a new request with the company from the request user, never the body', async () => {
    const { service, from, insert } = makeService({ error: null });

    await expect(
      service.createSkillRequest(owner, 'Geyser repair'),
    ).resolves.toEqual({ already_requested: false });
    expect(from).toHaveBeenCalledWith('skill_requests');
    expect(insert).toHaveBeenCalledWith({
      tenant_id: 'tenant-uuid',
      requested_by: 'owner-uuid',
      name: 'Geyser repair',
    });
  });

  it('treats a duplicate request for the same company as already requested', async () => {
    const { service } = makeService({ error: { code: '23505' } });

    await expect(
      service.createSkillRequest(owner, 'Geyser repair'),
    ).resolves.toEqual({ already_requested: true });
  });

  it('maps a name-check violation to the 400 validation message', async () => {
    const { service } = makeService({ error: { code: '23514' } });

    const error = await service
      .createSkillRequest(owner, 'x')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toEqual({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'Skill name must be 2 to 60 characters',
    });
  });

  it('maps any other database error to a 500 and logs it', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service } = makeService({ error: { code: '08006' } });

    const error = await service
      .createSkillRequest(owner, 'Geyser repair')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to save skill request',
    });
    expect(logger).toHaveBeenCalledWith('Failed to save skill request:', {
      error: { code: '08006' },
    });
  });
});
