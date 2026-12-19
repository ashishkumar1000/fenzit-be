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

import { Role } from '../../common/enums/role.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import {
  RunStoppedError,
  finishBatch,
  interruptBatch,
  markRowCreated,
  markRowFailed,
  setSmsStatus,
  touchRunning,
} from './employee-import-batch.store';
import { insertImportSummary } from './employee-import-audit';
import { writeImportRowInTx } from './employee-import-row-write';
import type { PendingRow } from './employee-import-plan';
import { EmployeeImportRunner, type RunInput } from './employee-import-runner';

export {
  RunStoppedError,
  finishBatch,
  insertImportSummary,
  interruptBatch,
  markRowCreated,
  markRowFailed,
  setSmsStatus,
  touchRunning,
  writeImportRowInTx,
};

export const caller: RequestUser = {
  userId: 'admin-1',
  tenantId: 'tenant-1',
  role: Role.COMPANY_ADMIN,
  platformAdmin: false,
  rawJwt: 'jwt',
};

export const ROW: PendingRow = {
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

export const rowAt = (
  rowNumber: number,
  fullName: string,
  mobile: string,
): PendingRow => ({
  ...ROW,
  rowNumber,
  clean: { ...ROW.clean, rowNumber, fullName, mobile },
});

export function harness(status: string = 'skipped_dev_client') {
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
