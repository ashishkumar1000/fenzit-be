import type { Meter, ObservableResult } from '@opentelemetry/api';
import {
  METRIC_DB_POOL_CONNECTIONS,
  initDomainMetrics,
  resetDbPoolStats,
  resetDomainMetrics,
} from '../../telemetry/domain-metrics';
import type { PgPoolFactory } from './pg-pool.factory';
import { DbPoolMetricsBinder } from './db-pool-metrics.binder';

type BatchCallback = (result: {
  observe(
    instrument: object,
    value: number,
    attributes?: Record<string, string>,
  ): void;
}) => void;

function stubMeter() {
  const callbacks: BatchCallback[] = [];
  const meter = {
    createCounter: () => ({ add: jest.fn() }),
    createHistogram: () => ({ record: jest.fn() }),
    createObservableGauge: (name: string) => ({ name }),
    addBatchObservableCallback: (cb: BatchCallback) => callbacks.push(cb),
  } as unknown as Meter;
  return { meter, callbacks };
}

function collect(callbacks: BatchCallback[]) {
  const seen: Array<{
    gauge: string;
    value: number;
    attributes?: Record<string, string>;
  }> = [];
  callbacks[0]({
    observe: (instrument, value, attributes) => {
      seen.push({
        gauge: (instrument as { name: string }).name,
        value,
        attributes,
      });
    },
  });
  return seen;
}

beforeEach(() => {
  resetDbPoolStats();
  resetDomainMetrics();
});

afterEach(() => {
  resetDbPoolStats();
  resetDomainMetrics();
  jest.restoreAllMocks();
});

describe('DbPoolMetricsBinder', () => {
  it('registers the pool stats seam on init and observes all three states', () => {
    const { meter, callbacks } = stubMeter();
    initDomainMetrics(meter);
    const stats = jest.fn(() => ({ total: 7, idle: 4, waiting: 2 }));
    const binder = new DbPoolMetricsBinder({
      stats,
    } as unknown as PgPoolFactory);

    binder.onModuleInit();

    expect(stats).toHaveBeenCalledTimes(0);
    expect(collect(callbacks)).toEqual([
      {
        gauge: METRIC_DB_POOL_CONNECTIONS,
        value: 7,
        attributes: { state: 'total' },
      },
      {
        gauge: METRIC_DB_POOL_CONNECTIONS,
        value: 4,
        attributes: { state: 'idle' },
      },
      {
        gauge: METRIC_DB_POOL_CONNECTIONS,
        value: 2,
        attributes: { state: 'waiting' },
      },
    ]);
    expect(stats).toHaveBeenCalledTimes(1);
  });

  it('returns null (observes nothing) when the pool snapshot throws', () => {
    const { meter, callbacks } = stubMeter();
    initDomainMetrics(meter);
    const stats = jest.fn(() => {
      throw new Error('pool gone');
    });
    const binder = new DbPoolMetricsBinder({
      stats,
    } as unknown as PgPoolFactory);
    binder.onModuleInit();

    expect(collect(callbacks)).toEqual([]);
    expect(stats).toHaveBeenCalledTimes(1);
  });

  it('clears the seam on module destroy so nothing dangles over a dead pool', () => {
    const { meter, callbacks } = stubMeter();
    initDomainMetrics(meter);
    const stats = jest.fn(() => ({ total: 1, idle: 1, waiting: 0 }));
    const binder = new DbPoolMetricsBinder({
      stats,
    } as unknown as PgPoolFactory);
    binder.onModuleInit();
    expect(collect(callbacks)).toHaveLength(3);

    binder.onModuleDestroy();

    expect(collect(callbacks)).toEqual([]);
    expect(stats).toHaveBeenCalledTimes(1);
  });
});
