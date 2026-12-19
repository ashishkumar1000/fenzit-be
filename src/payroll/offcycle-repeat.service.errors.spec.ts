import { REPEAT_COUNT_MESSAGE } from './dto/payroll-offcycle.dto';
import { PayrollOffCycleRepeatService } from './offcycle-repeat.service';
import {
  adminUser,
  buildWorld,
  createDto,
  errorOf,
  lineRow,
} from './offcycle-test-builder';

/**
 * PayrollOffCycleRepeatService boundaries: an invalid repeatMonths count
 * (missing, below 2, above 12, fractional) is refused with the DTO's own
 * message before any DB touch; and an insert that creates fewer lines than
 * planned fails the whole transaction with a 500 and no audit.
 */
function service() {
  const w = buildWorld({});
  return {
    w,
    service: new PayrollOffCycleRepeatService(
      w.supabaseClientFactory,
      w.pg,
      w.monthStatus,
    ),
  };
}

describe('PayrollOffCycleRepeatService — failure paths', () => {
  it.each([undefined, 0, 1, 13, 2.5, NaN])(
    'refuses repeatMonths=%p with 422 before any query',
    async (repeatMonths) => {
      const { service: repeatService, w } = service();
      const { status, body } = await errorOf(() =>
        repeatService.create(adminUser, createDto({ repeatMonths }) as never),
      );
      expect(status).toBe(422);
      expect(body['message']).toBe(REPEAT_COUNT_MESSAGE);
      expect(w.txQueries).toEqual([]);
    },
  );

  it('fails the transaction with 500 when fewer lines are inserted than planned', async () => {
    const w = buildWorld({});
    const original = w.tx.query;
    const tx = {
      query: jest.fn((sql: string, params?: unknown[]) => {
        if (sql.includes('insert into public.payroll_off_cycle_lines')) {
          return Promise.resolve({
            rows: [{ ...lineRow(), repeat_group_id: 'group-1' }],
          });
        }
        return Promise.resolve(original(sql, params));
      }),
    };
    const pg = {
      withTransaction: jest.fn((work: (c: unknown) => Promise<unknown>) =>
        work(tx),
      ),
    };
    const repeatService = new PayrollOffCycleRepeatService(
      w.supabaseClientFactory,
      pg as never,
      w.monthStatus,
    );
    const { status, body } = await errorOf(() =>
      repeatService.create(adminUser, createDto({ repeatMonths: 2 })),
    );
    expect(status).toBe(500);
    expect(body['message']).toBe('Failed to add the repeating extra payments');
    expect(w.rpc).not.toHaveBeenCalled();
  });
});
