import type { Meter } from '@opentelemetry/api';
import {
  METRIC_HTTP_DURATION,
  getAppMetrics,
  initAppMetrics,
  resetAppMetrics,
} from './app-metrics';
import {
  addRequestMetricsHooks,
  type MetricReply,
  type MetricRequest,
  type MetricsHookTarget,
} from './fastify-metrics.plugin';

interface RecordedSample {
  value: number;
  attributes?: Record<string, string>;
}

function stubMeter(recordImpl?: (value: number, attrs?: unknown) => void) {
  const samples: RecordedSample[] = [];
  const histogram = {
    record: jest.fn((value: number, attributes?: Record<string, string>) => {
      if (recordImpl) recordImpl(value, attributes);
      samples.push({ value, attributes });
    }),
  };
  const meter = {
    createHistogram: jest.fn(() => histogram),
    createObservableGauge: jest.fn(() => ({})),
    addBatchObservableCallback: jest.fn(),
  } as unknown as Meter;
  return { meter, histogram, samples };
}

type Hook = (
  request: MetricRequest,
  reply: MetricReply,
  done: () => void,
) => void;

function harness(): { hooks: Record<string, Hook>; target: MetricsHookTarget } {
  const hooks: Record<string, Hook> = {};
  const target = {
    addHook: jest.fn((type: 'onRequest' | 'onResponse', hook: Hook) => {
      hooks[type] = hook;
    }),
  } as unknown as MetricsHookTarget;
  addRequestMetricsHooks(target);
  return { hooks, target };
}

function request(over: Partial<MetricRequest> = {}): MetricRequest {
  return { method: 'GET', routeOptions: { url: '/api/v1/jobs' }, ...over };
}

const reply = (statusCode = 200): MetricReply => ({ statusCode });

beforeEach(() => {
  resetAppMetrics();
  jest.clearAllMocks();
});

afterEach(() => {
  resetAppMetrics();
  jest.restoreAllMocks();
});

describe('addRequestMetricsHooks', () => {
  it('registers exactly the onRequest and onResponse callback hooks', () => {
    const { hooks, target } = harness();
    expect(target.addHook).toHaveBeenCalledTimes(2);
    expect(Object.keys(hooks).sort()).toEqual(['onRequest', 'onResponse']);
  });

  it('stamps a start time on the request and invokes done', () => {
    const { hooks } = harness();
    const req = request();
    const done = jest.fn();

    hooks['onRequest'](req, reply(), done);

    expect(typeof req._metricsStart).toBe('bigint');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('records one histogram sample per response using the route template', () => {
    const { meter, samples } = stubMeter();
    initAppMetrics(meter);
    const { hooks } = harness();
    const bigintSpy = jest
      .spyOn(process.hrtime, 'bigint')
      .mockReturnValueOnce(0n)
      .mockReturnValueOnce(5_000_000n);
    const req: MetricRequest = {
      method: 'PATCH',
      routeOptions: { url: '/api/v1/customers/:id' },
    };
    const done = jest.fn();

    hooks['onRequest'](req, reply(204), jest.fn());
    hooks['onResponse'](req, reply(204), done);

    expect(bigintSpy).toHaveBeenCalledTimes(2);
    expect(meter.createHistogram).toHaveBeenCalledWith(
      METRIC_HTTP_DURATION,
      expect.objectContaining({ unit: 's' }),
    );
    expect(samples).toHaveLength(1);
    // 5_000_000ns = 5ms elapsed, recorded on the seconds histogram as 0.005s.
    expect(samples[0].value).toBe(0.005);
    expect(samples[0].attributes).toEqual({
      'http.route': '/api/v1/customers/:id',
      'http.request.method': 'PATCH',
      'http.response.status_code': '204',
    });
    expect(done).toHaveBeenCalledTimes(1);
    bigintSpy.mockRestore();
  });

  it('never records the health probe', () => {
    const { meter, samples } = stubMeter();
    initAppMetrics(meter);
    const { hooks } = harness();
    const done = jest.fn();

    hooks['onResponse'](
      {
        method: 'GET',
        routeOptions: { url: '/api/v1/health' },
        _metricsStart: process.hrtime.bigint(),
      },
      reply(200),
      done,
    );

    expect(samples).toEqual([]);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('skips recording when telemetry metrics were never initialised', () => {
    const { hooks } = harness();
    const done = jest.fn();
    hooks['onResponse'](
      {
        method: 'GET',
        routeOptions: { url: '/api/v1/jobs' },
        _metricsStart: process.hrtime.bigint(),
      },
      reply(200),
      done,
    );
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('skips recording when no start time was stamped (hook ordering)', () => {
    const { meter, samples } = stubMeter();
    initAppMetrics(meter);
    const { hooks } = harness();
    const done = jest.fn();

    hooks['onResponse'](request({ _metricsStart: undefined }), reply(), done);

    expect(samples).toEqual([]);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('labels an unmatched route (404) as "unmatched" to bound cardinality', () => {
    const { meter, samples } = stubMeter();
    initAppMetrics(meter);
    const { hooks } = harness();

    hooks['onResponse'](
      {
        method: 'GET',
        routeOptions: undefined,
        _metricsStart: process.hrtime.bigint(),
      },
      reply(404),
      jest.fn(),
    );

    expect(samples).toHaveLength(1);
    expect(samples[0].attributes?.['http.route']).toBe('unmatched');
    expect(samples[0].attributes?.['http.response.status_code']).toBe('404');
  });

  it('drops the sample and still completes the response when recording throws', () => {
    const { meter } = stubMeter(() => {
      throw new Error('histogram exploded');
    });
    initAppMetrics(meter);
    const { hooks } = harness();
    const done = jest.fn();

    expect(() =>
      hooks['onResponse'](
        {
          method: 'GET',
          routeOptions: { url: '/api/v1/jobs' },
          _metricsStart: process.hrtime.bigint(),
        },
        reply(200),
        done,
      ),
    ).not.toThrow();
    expect(done).toHaveBeenCalledTimes(1);
  });
});

describe('app metrics registry', () => {
  it('is null before init and publishes after init', () => {
    expect(getAppMetrics()).toBeNull();
    const { meter } = stubMeter();
    initAppMetrics(meter);
    expect(getAppMetrics()).not.toBeNull();
    resetAppMetrics();
    expect(getAppMetrics()).toBeNull();
  });
});
