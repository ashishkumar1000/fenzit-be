import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { UsersController } from './users.controller';
import type { UsersService } from './users.service';
import type { AvatarService } from './avatar.service';

const user: RequestUser = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  role: Role.EMPLOYEE,
  platformAdmin: false,
  rawJwt: 'jwt',
};

describe('UsersController routes', () => {
  let usersService: {
    getMyProfile: jest.Mock;
    getMyAccess: jest.Mock;
    markTrialWelcomeSeen: jest.Mock;
    updateMyProfile: jest.Mock;
  };
  let avatarService: {
    requestUpload: jest.Mock;
    confirmUpload: jest.Mock;
  };
  let controller: UsersController;

  beforeEach(() => {
    usersService = {
      getMyProfile: jest.fn().mockResolvedValue({ role: Role.EMPLOYEE }),
      getMyAccess: jest.fn().mockReturnValue({ role: Role.EMPLOYEE }),
      markTrialWelcomeSeen: jest.fn().mockResolvedValue({ welcomeSeen: true }),
      updateMyProfile: jest.fn().mockResolvedValue({}),
    };
    avatarService = {
      requestUpload: jest.fn().mockResolvedValue({ uploadUrl: 'u' }),
      confirmUpload: jest.fn().mockResolvedValue(undefined),
    };
    controller = new UsersController(
      usersService as unknown as UsersService,
      avatarService as unknown as AvatarService,
    );
  });

  it('forwards the profile query to the users service', async () => {
    const query = { jobsScope: 'today' as const, jobsLimit: 5 };

    await controller.getMyProfile(user, query);

    expect(usersService.getMyProfile).toHaveBeenCalledWith(user, query);
  });

  it('delegates the lean access, trial welcome and profile update routes', async () => {
    const dto = { name: 'Ravi' };

    await controller.getMyAccess(user);
    await controller.markTrialWelcomeSeen(user);
    await controller.updateMyProfile(user, dto);

    expect(usersService.getMyAccess).toHaveBeenCalledWith(user);
    expect(usersService.markTrialWelcomeSeen).toHaveBeenCalledWith(user);
    expect(usersService.updateMyProfile).toHaveBeenCalledWith(user, dto);
  });

  it('delegates the avatar upload-url request', async () => {
    const dto = { mimeType: 'image/png' as const, sizeBytes: 1024 };

    await expect(controller.requestAvatarUpload(user, dto)).resolves.toEqual({
      uploadUrl: 'u',
    });
    expect(avatarService.requestUpload).toHaveBeenCalledWith(user, dto);
  });

  it('confirms the avatar before reloading the profile', async () => {
    const profile = { role: Role.EMPLOYEE, name: 'Ravi' };
    usersService.getMyProfile.mockResolvedValue(profile);
    const order: string[] = [];
    avatarService.confirmUpload.mockImplementation(async () => {
      order.push('confirm');
    });
    usersService.getMyProfile.mockImplementation(async () => {
      order.push('profile');
      return profile;
    });

    await expect(
      controller.confirmAvatar(user, { key: 'avatars/user-1/p.png' }),
    ).resolves.toBe(profile);
    expect(avatarService.confirmUpload).toHaveBeenCalledWith(
      user,
      'avatars/user-1/p.png',
    );
    expect(usersService.getMyProfile).toHaveBeenCalledWith(user, {});
    expect(order).toEqual(['confirm', 'profile']);
  });

  it('does not reload the profile when the avatar confirm refuses', async () => {
    avatarService.confirmUpload.mockRejectedValue(new Error('bad photo'));

    await expect(
      controller.confirmAvatar(user, { key: 'avatars/user-1/p.png' }),
    ).rejects.toThrow('bad photo');
    expect(usersService.getMyProfile).not.toHaveBeenCalled();
  });
});
