import { Logger } from '@nestjs/common';
import {
  ROW,
  RunStoppedError,
  finishBatch,
  harness,
  insertImportSummary,
  interruptBatch,
  markRowCreated,
  markRowFailed,
  rowAt,
  setSmsStatus,
  touchRunning,
  writeImportRowInTx,
} from './employee-import-runner-test-builder';
import {
  INTERRUPTED_ISSUE,
  MANAGER_NOT_IMPORTED,
} from './employee-import-errors';
import type { PendingRow } from './employee-import-plan';

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('EmployeeImportRunner — row and run failure paths', () => {
  it('stop() interrupts the run at the next row and writes no rows of its own', async () => {
    const h = harness();
    h.runner.stop();

    await h.runner.run(h.input);

    expect(writeImportRowInTx).not.toHaveBeenCalled();
    expect(markRowFailed).not.toHaveBeenCalled();
    expect(interruptBatch).toHaveBeenCalledWith(
      expect.anything(),
      'batch-1',
      INTERRUPTED_ISSUE,
      false,
    );
  });

  it('a row stopped while touching the running batch aborts the loop without failing the row', async () => {
    (touchRunning as jest.Mock).mockRejectedValueOnce(new RunStoppedError());
    const h = harness();

    await h.runner.run(h.input);

    expect(markRowFailed).not.toHaveBeenCalled();
    expect(h.sendInviteSms).not.toHaveBeenCalled();
    expect(interruptBatch).toHaveBeenCalled();
  });

  it('a row write failure logs only the error tag (no row values) and imports the next row', async () => {
    const dbError = Object.assign(
      new Error(
        'PAN ABCPE1234F bank 1234567890 mobile 9123456789 Asha Rao Ravi Kumar',
      ),
      {
        code: '23505',
        constraint: 'memberships_tenant_employee_code_key',
        detail: 'Key (employee_code)=(EMP-001) PAN ABCPE1234F',
        hint: 'sensitive hint with 9876543210',
      },
    );
    (writeImportRowInTx as jest.Mock).mockRejectedValueOnce(dbError);
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const second = rowAt(3, 'Ravi Kumar', '9123456789');
    const h = harness();

    await h.runner.run({ ...h.input, rows: [ROW, second] });

    const logged = JSON.stringify(warn.mock.calls);
    expect(warn).toHaveBeenCalledWith(
      'Import row not created: 23505:memberships_tenant_employee_code_key',
    );
    for (const secret of [
      'ABCPE1234F',
      '1234567890',
      '9123456789',
      '9876543210',
      'Asha Rao',
      'Ravi Kumar',
      'sensitive hint',
      'detail',
    ]) {
      expect(logged).not.toContain(secret);
    }
    expect(markRowFailed).toHaveBeenCalledTimes(1);
    expect(markRowFailed).toHaveBeenCalledWith(
      expect.anything(),
      'batch-1',
      2,
      'This employee ID is already being used in your company.',
    );
    expect(writeImportRowInTx).toHaveBeenCalledTimes(2);
    expect(markRowCreated).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ rowNumber: 3, userId: 'user-1' }),
    );
    expect(h.sendInviteSms).toHaveBeenCalledWith(
      expect.objectContaining({ phoneNumber: '9123456789' }),
    );
    expect(finishBatch).toHaveBeenCalledTimes(1);
  });

  it('a report whose same-file manager did not import fails with the manager issue', async () => {
    (writeImportRowInTx as jest.Mock).mockRejectedValueOnce(
      new Error('manager row failed'),
    );
    const report: PendingRow = {
      ...rowAt(3, 'Asha Rao', '9876543210'),
      parentRowNumber: 2,
    };
    const h = harness();

    await h.runner.run({ ...h.input, rows: [ROW, report] });

    expect(writeImportRowInTx).toHaveBeenCalledTimes(1);
    expect(markRowFailed).toHaveBeenCalledWith(
      expect.anything(),
      'batch-1',
      3,
      MANAGER_NOT_IMPORTED,
    );
    expect(h.sendInviteSms).not.toHaveBeenCalled();
  });

  it('an SMS send rejection becomes sms_status failed, never a failed row', async () => {
    const h = harness();
    h.sendInviteSms.mockRejectedValueOnce(new Error('sms down'));

    await h.runner.run(h.input);

    expect(setSmsStatus).toHaveBeenCalledWith(
      expect.anything(),
      'batch-1',
      2,
      'failed',
    );
    expect(markRowFailed).not.toHaveBeenCalled();
    expect(insertImportSummary).toHaveBeenCalledWith(expect.anything(), {
      userId: 'admin-1',
      tenantId: 'tenant-1',
      batchId: 'batch-1',
      counts: { created: 1, failed: 0, skipped: 0 },
    });
  });

  it('a failed SMS status save only logs; the run still finishes', async () => {
    (setSmsStatus as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const h = harness();

    await expect(h.runner.run(h.input)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Import SMS status not saved:'),
    );
    expect(finishBatch).toHaveBeenCalled();
  });

  it('a finish that returns null (batch interrupted meanwhile) interrupts again', async () => {
    (finishBatch as jest.Mock).mockResolvedValueOnce(null);
    const h = harness();

    await h.runner.run(h.input);

    expect(interruptBatch).toHaveBeenCalled();
    expect(insertImportSummary).not.toHaveBeenCalled();
  });

  it('an audit summary rejection is logged and does not turn a finished run interrupted', async () => {
    (insertImportSummary as jest.Mock).mockRejectedValueOnce(
      new Error('audit down'),
    );
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const h = harness();

    await expect(h.runner.run(h.input)).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Import summary audit failed:'),
    );
    expect(interruptBatch).not.toHaveBeenCalled();
    expect(finishBatch).toHaveBeenCalled();
  });

  it('an inactive-admin audit skip only logs a warning; the run stays done', async () => {
    (insertImportSummary as jest.Mock).mockResolvedValueOnce(false);
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const h = harness();

    await expect(h.runner.run(h.input)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      'Import summary audit skipped: the admin is no longer active',
    );
    expect(interruptBatch).not.toHaveBeenCalled();
  });
});
