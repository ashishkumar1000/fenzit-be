import 'reflect-metadata';
import { Role } from '../../common/enums/role.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import { EmployeeImportController } from './employee-import.controller';
import type { EmployeeImportCommitService } from './employee-import-commit.service';

// The bulk-import commit is the one invite path whose request is over before
// the texts go out, so the channel is captured here and carried in memory into
// the background run (spec-dev-client-sms-skip). A wrong parameter order, or a
// dropped argument, would text every row for real from a dev build — and the
// runner's own suite builds its input directly, so it cannot catch this seam.
describe('EmployeeImportController — commit channel wiring', () => {
  const user: RequestUser = {
    userId: 'admin-1',
    tenantId: 'tenant-1',
    role: Role.COMPANY_ADMIN,
    platformAdmin: false,
    rawJwt: 'jwt',
  };

  const dto = {
    fileName: 'team.xlsx',
    inviteMode: 'now' as const,
    rows: [],
  };

  function controller(start: jest.Mock) {
    const commitService = { start } as unknown as EmployeeImportCommitService;
    return new EmployeeImportController(
      {} as never,
      {} as never,
      commitService,
      {} as never,
      {} as never,
      {} as never,
    );
  }

  it('hands the X-Client-Channel value to the commit service', async () => {
    const start = jest.fn().mockResolvedValue({ batchId: 'b-1' });
    const c = controller(start);

    await c.commit(user, 'idem-key', dto as never, 'dev');

    expect(start).toHaveBeenCalledWith(user, dto, 'idem-key', 'dev');
  });

  it('hands an absent header on as undefined, so a release client imports as today', async () => {
    const start = jest.fn().mockResolvedValue({ batchId: 'b-1' });
    const c = controller(start);

    await c.commit(user, 'idem-key', dto as never, undefined);

    expect(start).toHaveBeenCalledWith(user, dto, 'idem-key', undefined);
  });

  // The key check stays ahead of the service call: a missing key is a 422, not
  // a run that starts with an unusable batch.
  it('still refuses a commit with no idempotency key, without calling the service', () => {
    const start = jest.fn();
    const c = controller(start);

    let thrown: unknown;
    try {
      c.commit(user, undefined, dto as never, 'dev');
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toMatchObject({ status: 422 });
    expect(start).not.toHaveBeenCalled();
  });
});
