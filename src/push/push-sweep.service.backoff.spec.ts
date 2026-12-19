import type { ConfigService } from '@nestjs/config';
import type { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { PushSender } from './push-sender.port';
import { PushSweepService } from './push-sweep.service';

class StubSender extends PushSender {
  async sendEach() {
    return [];
  }
}

function service(): PushSweepService {
  const pg = {
    withTransaction: jest.fn(),
  } as unknown as PgPoolFactory;
  const config = { get: () => undefined } as unknown as ConfigService;
  return new PushSweepService(pg, new StubSender(), config);
}

describe('PushSweepService retry backoff', () => {
  afterEach(() => jest.restoreAllMocks());

  it('waits 1s after the first failure and 2s after the second, plus 0–499ms jitter', () => {
    const sweep = service();
    const delay = (sweep as unknown as { retryDelayMs: (n: number) => number })
      .retryDelayMs;

    jest.spyOn(Math, 'random').mockReturnValue(0);
    expect(delay.call(sweep, 1)).toBe(1000);
    expect(delay.call(sweep, 2)).toBe(2000);

    jest.spyOn(Math, 'random').mockReturnValue(0.998);
    expect(delay.call(sweep, 1)).toBe(1499);
    expect(delay.call(sweep, 2)).toBe(2499);
  });
});
