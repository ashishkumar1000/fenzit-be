import { PayrollOffCycleService } from './payroll-offcycle.service';
import {
  adminUser,
  buildWorld,
  createDto,
  errorOf,
} from './offcycle-test-builder';

/**
 * PayrollOffCycleService failure branches: an insert returning no row is a
 * 500 and writes no audit; a failed list query is a 500 without DB text.
 */
describe('PayrollOffCycleService — failure branches', () => {
  function serviceWith(opts: Parameters<typeof buildWorld>[0] = {}) {
    const w = buildWorld(opts);
    return {
      ...w,
      service: new PayrollOffCycleService(
        w.supabaseClientFactory,
        w.pg,
        w.monthStatus,
      ),
    };
  }

  it('turns an insert returning no row into a 500 and audits nothing', async () => {
    const t = serviceWith({ insertRows: [] });
    const { status, body } = await errorOf(() =>
      t.service.create(adminUser, createDto()),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to add the extra payment');
    expect(t.rpc).not.toHaveBeenCalled();
  });

  it('turns a failed list query into a 500 without DB text', async () => {
    const t = serviceWith({
      list: { data: null, error: { message: 'db exploded' } },
    });
    const { status, body } = await errorOf(() => t.service.list(adminUser));
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to load the extra payments');
    expect(String(body['message'])).not.toContain('db exploded');
  });
});
