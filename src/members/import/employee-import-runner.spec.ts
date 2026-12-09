/**
 * The import run's dev-client skip (spec-dev-client-sms-skip).
 *
 * The commit captures `X-Client-Channel` and hands it to the background run in
 * memory — the request is gone by the time a row sends. This suite pins that
 * the runner forwards it to the shared invite path and stores the status the
 * path answers, so a dev client's imported rows read `skipped_dev_client`
 * instead of "waiting to send".
 *
 * The DB-touching collaborators are mocked: this is a wiring test, and the
 * per-row writes have their own coverage.
 */
jest.mock('./employee-import-row-write', () => ({
  writeImportRowInTx: jest
    .fn()
    .mockResolvedValue({ userId: 'user-1', wasReactivated: false }),
}));

jest.mock('./employee-import-batch.store', () => {
  class RunStoppedError extends Error {}
  return {
    RunStoppedError,
    touchRunning: jest.fn().mockResolvedValue(undefined),
    markRowCreated: jest.fn().mockResolvedValue(undefined),
    markRowFailed: jest.fn().mockResolvedValue(undefined),
    setSmsStatus: jest.fn().mockResolvedValue(undefined),
    finishBatch: jest
      .fn()
      .mockResolvedValue({ created: 1, failed: 0, skipped: 0 }),
    interruptBatch: jest.fn().mockResolvedValue(undefined),
  };
});

jest.mock('./employee-import-audit', () => ({
  insertImportSummary: jest.fn().mockResolvedValue(true),
}));

import type { RequestUser } from '../../common/interfaces/request-user.interface';
import { Role } from '../../common/enums/role.enum';
import { setSmsStatus } from './employee-import-batch.store';
import type { PendingRow } from './employee-import-plan';
import { EmployeeImportRunner, type RunInput } from './employee-import-runner';

const caller: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

const ROW: PendingRow = {
  rowNumber: 2,
  clean: {
    rowNumber: 2,
    fullName: 'Asha Rao',
    mobile: '9876543210',
    role: 'technician',
    officeId: null,
    skillIds: [],
    reportsToRaw: '',
    employeeCode: null,
    designation: null,
    department: null,
    joinDate: null,
    dateOfBirth: null,
    fathersName: null,
    mothersName: null,
    spousesName: null,
    pan: null,
    uan: null,
    esiNumber: null,
    pfAccount: null,
    bankAccount: null,
    ifsc: null,
    bankName: null,
  },
  parentRowNumber: null,
  existingManagerUserId: null,
};

function harness(status: string = 'skipped_dev_client') {
  const sendInviteSms = jest.fn().mockResolvedValue(status);
  const tx = { query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }) };
  const withTransaction = jest.fn((work: (t: unknown) => Promise<unknown>) =>
    work(tx),
  );
  const runner = new EmployeeImportRunner(
    { withTransaction } as never,
    {} as never,
    { sendInviteSms } as never,
  );
  const input: RunInput = {
    batchId: 'batch-1',
    caller,
    tenantId: 'tenant-1',
    inviteMode: 'now',
    rows: [ROW],
    today: '2026-12-02',
    clientChannel: 'dev',
  };
  return { runner, input, sendInviteSms, withTransaction };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('EmployeeImportRunner — dev-client channel', () => {
  it('forwards the channel captured at commit to the shared invite path', async () => {
    const h = harness();

    await h.runner.run(h.input);

    expect(h.sendInviteSms).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        membershipUserId: 'user-1',
        phoneNumber: '9876543210',
        clientChannel: 'dev',
      }),
    );
  });

  it('stores the skipped status the send path answered on that row', async () => {
    const h = harness('skipped_dev_client');

    await h.runner.run(h.input);

    expect(setSmsStatus).toHaveBeenCalledWith(
      expect.anything(),
      'batch-1',
      2,
      'skipped_dev_client',
    );
  });

  it('a production commit carries no channel, so the row sends as today', async () => {
    const h = harness('sent');

    await h.runner.run({ ...h.input, clientChannel: undefined });

    expect(h.sendInviteSms).toHaveBeenCalledWith(
      expect.objectContaining({ clientChannel: undefined }),
    );
    expect(setSmsStatus).toHaveBeenCalledWith(
      expect.anything(),
      'batch-1',
      2,
      'sent',
    );
  });

  it('a later-mode import never reaches the SMS path', async () => {
    const h = harness();

    await h.runner.run({ ...h.input, inviteMode: 'later' });

    expect(h.sendInviteSms).not.toHaveBeenCalled();
  });
});
