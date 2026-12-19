import { ErrorCode } from '../common/enums/error-code.enum';
import { PayrollOffCycleUpdateService } from './offcycle-update.service';
import {
  LINE_ID,
  adminUser,
  buildWorld,
  errorOf,
  lineRow,
} from './offcycle-test-builder';

/**
 * PayrollOffCycleUpdateService failure branches: a failed pre-read is a 500;
 * a line that vanished before the locked re-read answers 404; and an update
 * statement that returns no row answers 404 without an audit row.
 */
describe('PayrollOffCycleUpdateService — failure paths', () => {
  function serviceWith(opts: Parameters<typeof buildWorld>[0]) {
    const w = buildWorld(opts);
    return {
      ...w,
      service: new PayrollOffCycleUpdateService(
        w.supabaseClientFactory,
        w.pg,
        w.monthStatus,
      ),
    };
  }

  it('turns a failed pre-read into a 500 and opens no transaction', async () => {
    const t = serviceWith({
      line: { data: null, error: { message: 'down' } },
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { label: 'Renamed' }),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to update the extra payment');
    expect(t.txQueries).toEqual([]);
  });

  it('answers 404 when the line vanishes before the locked re-read', async () => {
    const t = serviceWith({
      line: { data: lineRow(), error: null },
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { label: 'Renamed' }),
    );
    expect(status).toBe(404);
    expect(body['error_code']).toBe(ErrorCode.RESOURCE_NOT_FOUND);
    expect(body['message']).toBe('This extra payment no longer exists');
  });

  it('answers 404 when the update statement returns no row', async () => {
    const t = serviceWith({
      line: { data: lineRow(), error: null },
      freshStatus: 'staged',
      insertRows: [],
    });
    const { status, body } = await errorOf(() =>
      t.service.update(adminUser, LINE_ID, { label: 'Renamed' }),
    );
    expect(status).toBe(404);
    expect(body['message']).toBe('This extra payment no longer exists');
    expect(t.rpc).not.toHaveBeenCalled();
  });
});
