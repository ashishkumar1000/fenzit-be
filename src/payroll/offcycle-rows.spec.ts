import { ErrorCode } from '../common/enums/error-code.enum';
import { employeeNames, rethrowRemovalRefusal } from './offcycle-rows';

/**
 * offcycle-rows: a removal refusal only rewrites the recovery-more-than-pay
 * error (any other error is rethrown unchanged), and employeeNames returns
 * an empty map and logs when the membership read fails instead of failing
 * the whole list.
 */
describe('rethrowRemovalRefusal', () => {
  it('rewrites the recovery-more-than-pay refusal into the removal sentence', () => {
    const original = {
      getResponse: () => ({ error_code: ErrorCode.RECOVERY_MORE_THAN_PAY }),
    };
    let caught: unknown;
    try {
      rethrowRemovalRefusal(original, 'Asha', '2026-10');
    } catch (e) {
      caught = e;
    }
    expect(caught).toMatchObject({
      status: 422,
      response: {
        error_code: ErrorCode.RECOVERY_MORE_THAN_PAY,
        message:
          "Cancelling this would leave Asha's recoveries bigger than their pay for October 2026. Cancel or reduce a recovery first.",
      },
    });
  });

  it('rethrows any other error unchanged', () => {
    const original = new Error('db down');
    expect(() => rethrowRemovalRefusal(original, 'Asha', '2026-10')).toThrow(
      original,
    );
    const noResponse = { code: 'other' };
    let caught: unknown;
    try {
      rethrowRemovalRefusal(noResponse, 'Asha', '2026-10');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(noResponse);
  });
});

describe('employeeNames', () => {
  it('returns an empty map and logs when the membership read fails', async () => {
    const logger = { error: jest.fn() };
    const inFn = jest.fn();
    const qb: Record<string, unknown> = {};
    qb['select'] = jest.fn(() => qb);
    qb['eq'] = jest.fn(() => qb);
    qb['in'] = jest.fn((col: string, ids: string[]) => {
      inFn(col, ids);
      return qb;
    });
    qb['then'] = (resolve: (v: unknown) => unknown) =>
      Promise.resolve({ data: null, error: { message: 'down' } }).then(resolve);
    const admin = {
      from: jest.fn((table: string) => {
        if (table !== 'memberships')
          throw new Error(`unexpected table ${table}`);
        return qb;
      }),
    };
    const result = await employeeNames(
      admin as never,
      logger as never,
      'tenant-1',
      ['m1', 'm1'],
    );
    expect(result.size).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to read the membership names:',
      { error: { message: 'down' } },
    );
    expect(inFn).toHaveBeenCalledWith('id', ['m1']);
  });

  it('returns an empty map without querying when there are no ids', async () => {
    const admin = { from: jest.fn() };
    const result = await employeeNames(
      admin as never,
      { error: jest.fn() } as never,
      'tenant-1',
      [],
    );
    expect(result.size).toBe(0);
    expect(admin.from).not.toHaveBeenCalled();
  });
});
