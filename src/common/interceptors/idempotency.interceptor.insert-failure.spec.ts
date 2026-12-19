import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import type { SupabaseClientFactory } from '../factories/supabase-client.factory';
import { IdempotencyInterceptor } from './idempotency.interceptor';

const KEY = '11111111-1111-4111-8111-111111111111';
const USER = { userId: 'tech-1', tenantId: 'tenant-uuid' };
const BODY = { ok: true };

function lookupChain(result: { data: unknown; error: unknown }) {
  const maybeSingle = jest.fn().mockResolvedValue(result);
  const gt = jest.fn().mockReturnValue({ maybeSingle });
  const eq3 = jest.fn().mockReturnValue({ gt });
  const eq2 = jest.fn().mockReturnValue({ eq: eq3 });
  const eq1 = jest.fn().mockReturnValue({ eq: eq2 });
  const select = jest.fn().mockReturnValue({ eq: eq1 });
  return { select, eq1, eq2, eq3, gt };
}

function context(): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        headers: { 'x-idempotency-key': KEY },
        user: USER,
        body: undefined,
        method: 'POST',
        url: '/api/v1/jobs/job-uuid/workflow',
      }),
    }),
  } as unknown as ExecutionContext;
}

const next: CallHandler = { handle: () => of(BODY) };

function setup(insert: jest.Mock) {
  const from = jest.fn(() => ({
    ...lookupChain({ data: null, error: null }),
    insert,
  }));
  const factory = {
    createAdmin: jest.fn(() => ({ from })),
  } as unknown as SupabaseClientFactory;
  const interceptor = new IdempotencyInterceptor(factory);
  const logSpy = jest
    .spyOn(interceptor['logger'], 'error')
    .mockImplementation(() => undefined);
  return { interceptor, logSpy };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => jest.restoreAllMocks());

describe('IdempotencyInterceptor — best-effort insert logging', () => {
  it('logs a non-duplicate insert error and still resolves the response', async () => {
    const insertError = { code: '08006', message: 'connection lost' };
    const insert = jest.fn().mockResolvedValue({ error: insertError });
    const { interceptor, logSpy } = setup(insert);

    const result$ = await interceptor.intercept(context(), next);
    expect(await lastValueFrom(result$)).toEqual(BODY);
    await flush();

    expect(logSpy).toHaveBeenCalledWith('idempotency_log insert failed', {
      insertError,
    });
  });

  it('logs a rejected insert promise and still resolves the response', async () => {
    const cause = new Error('network down');
    const insert = jest.fn().mockRejectedValue(cause);
    const { interceptor, logSpy } = setup(insert);

    const result$ = await interceptor.intercept(context(), next);
    expect(await lastValueFrom(result$)).toEqual(BODY);
    await flush();

    expect(logSpy).toHaveBeenCalledWith('idempotency_log insert threw', {
      cause,
    });
  });

  it('does not log when the insert succeeds or hits a 23505 duplicate', async () => {
    for (const error of [null, { code: '23505' }]) {
      const insert = jest.fn().mockResolvedValue({ error });
      const { interceptor, logSpy } = setup(insert);
      const result$ = await interceptor.intercept(context(), next);
      await lastValueFrom(result$);
      await flush();
      expect(logSpy).not.toHaveBeenCalled();
    }
  });
});
