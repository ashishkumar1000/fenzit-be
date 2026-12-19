import { Role } from '../common/enums/role.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { SkillsController } from './skills.controller';
import type { SkillsService } from './skills.service';

const owner: RequestUser = {
  userId: 'owner-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

describe('SkillsController routes', () => {
  let service: {
    listGlobalSkills: jest.Mock;
    createSkillRequest: jest.Mock;
  };
  let controller: SkillsController;

  beforeEach(() => {
    service = {
      listGlobalSkills: jest.fn().mockResolvedValue([]),
      createSkillRequest: jest.fn(),
    };
    controller = new SkillsController(service as unknown as SkillsService);
  });

  it('returns the global catalog wrapped in a skills key', async () => {
    const skills = [{ id: 's1', name: 'Plumbing' }];
    service.listGlobalSkills.mockResolvedValue(skills);

    await expect(controller.listGlobalSkills(owner)).resolves.toEqual({
      skills,
    });
    expect(service.listGlobalSkills).toHaveBeenCalledWith(owner);
  });

  it('keeps the default 201 for a first skill request and does not touch the status', async () => {
    service.createSkillRequest.mockResolvedValue({ already_requested: false });
    const res = { status: jest.fn() };

    await expect(
      controller.requestSkill(owner, { name: 'Geyser' }, res),
    ).resolves.toEqual({ already_requested: false });
    expect(service.createSkillRequest).toHaveBeenCalledWith(owner, 'Geyser');
    expect(res.status).not.toHaveBeenCalled();
  });

  it('answers 200 when the company already requested the same skill', async () => {
    service.createSkillRequest.mockResolvedValue({ already_requested: true });
    const res = { status: jest.fn() };

    await expect(
      controller.requestSkill(owner, { name: 'Geyser' }, res),
    ).resolves.toEqual({ already_requested: true });
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
