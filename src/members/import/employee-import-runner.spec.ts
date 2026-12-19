/**
 * The import run's dev-client skip (spec-dev-client-sms-skip).
 *
 * The commit captures `X-Client-Channel` and hands it to the background run in
 * memory — the request is gone by the time a row sends. This suite pins that
 * the runner forwards it to the shared invite path and stores the status the
 * path answers, so a dev client's imported rows read `skipped_dev_client`
 * instead of "waiting to send".
 *
 * The DB-touching collaborators are mocked in the local test builder: this is
 * a wiring test, and the per-row writes have their own coverage.
 */
import { Logger } from '@nestjs/common';
import {
  harness,
  interruptBatch,
  markRowFailed,
  setSmsStatus,
  writeImportRowInTx,
} from './employee-import-runner-test-builder';

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  jest.restoreAllMocks();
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

describe('EmployeeImportRunner — crash isolation', () => {
  it('an unexpected loop error is logged without row values and the batch is interrupted', async () => {
    (writeImportRowInTx as jest.Mock).mockRejectedValueOnce(
      new Error('row write failed'),
    );
    (markRowFailed as jest.Mock).mockRejectedValueOnce(new Error('db down'));
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const h = harness();

    await expect(h.runner.run(h.input)).resolves.toBeUndefined();

    expect(interruptBatch).toHaveBeenCalled();
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).toContain('Import run failed:');
    expect(logged).not.toContain('9876543210');
    expect(logged).not.toContain('Asha Rao');
  });

  it('an interrupt write failure is logged instead of throwing out of the run', async () => {
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const h = harness();
    h.runner.stop();
    h.withTransaction.mockRejectedValueOnce(new Error('pg down'));

    await expect(h.runner.run(h.input)).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Could not mark the import interrupted:'),
    );
  });
});
