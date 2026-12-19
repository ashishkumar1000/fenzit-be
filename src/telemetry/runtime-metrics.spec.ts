import type { Meter, ObservableResult } from '@opentelemetry/api';

const mockMonitor = {
  enable: jest.fn(),
  reset: jest.fn(),
  unref: jest.fn(),
  disable: jest.fn(),
  mean: Number.NaN,
};
const mockMonitorEventLoopDelay = jest.fn(() => mockMonitor);

jest.mock('perf_hooks', () => ({
  monitorEventLoopDelay: (...args: unknown[]) =>
    mockMonitorEventLoopDelay(...args),
}));

type RuntimeMetrics = typeof import('./runtime-metrics');

/** Fresh module per test resets its private CPU-window + loop-monitor state. */
function loadFresh(): RuntimeMetrics {
  let loaded!: RuntimeMetrics;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded = require('./runtime-metrics') as RuntimeMetrics;
  });
  return loaded;
}

type Callback = (obs: ObservableResult) => void;

function stubMeter() {
  const callbacks = new Map<string, Callback>();
  const options = new Map<string, Record<string, unknown>>();
  const meter = {
    createObservableGauge: jest.fn(
      (name: string, opts: Record<string, unknown>) => {
        options.set(name, opts);
        return {
          addCallback: (cb: Callback) => {
            callbacks.set(name, cb);
          },
        };
      },
    ),
  } as unknown as Meter;
  return { meter, callbacks, options };
}

function collector() {
  const values: number[] = [];
  const obs = {
    observe: (value: number) => {
      values.push(value);
    },
  } as unknown as ObservableResult;
  return { values, obs };
}

const GAUGE_NAMES = [
  'process.memory.rss',
  'process.memory.heap_used',
  'process.cpu.utilization',
  'process.uptime',
  'node.eventloop.delay',
];

beforeEach(() => {
  jest.clearAllMocks();
  mockMonitor.mean = Number.NaN;
  mockMonitorEventLoopDelay.mockImplementation(() => mockMonitor);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('initRuntimeMetrics', () => {
  it('registers the process gauges and arms the event-loop monitor', () => {
    const runtime = loadFresh();
    const { meter, callbacks, options } = stubMeter();

    runtime.initRuntimeMetrics(meter);

    expect([...callbacks.keys()]).toEqual(GAUGE_NAMES);
    expect(options.get('process.memory.rss')).toMatchObject({ unit: 'By' });
    expect(options.get('process.uptime')).toMatchObject({ unit: 's' });
    expect(mockMonitor.enable).toHaveBeenCalledTimes(1);
    expect(mockMonitor.unref).toHaveBeenCalledTimes(1);

    runtime.shutdownRuntimeMetrics();
    expect(mockMonitor.disable).toHaveBeenCalledTimes(1);
    // Idempotent: the monitor is already cleared.
    runtime.shutdownRuntimeMetrics();
    expect(mockMonitor.disable).toHaveBeenCalledTimes(1);
  });

  it('observes current RSS, heap and uptime values', () => {
    const runtime = loadFresh();
    const { meter, callbacks } = stubMeter();
    jest.spyOn(process, 'memoryUsage').mockReturnValue({
      rss: 123,
      heapUsed: 45,
    } as NodeJS.MemoryUsage);
    jest.spyOn(process, 'uptime').mockReturnValue(42);

    runtime.initRuntimeMetrics(meter);

    for (const name of [
      'process.memory.rss',
      'process.memory.heap_used',
      'process.uptime',
    ]) {
      const { values, obs } = collector();
      callbacks.get(name)!(obs);
      expect(values).toHaveLength(1);
    }
    const rss = collector();
    callbacks.get('process.memory.rss')!(rss.obs);
    expect(rss.values).toEqual([123]);
    const heap = collector();
    callbacks.get('process.memory.heap_used')!(heap.obs);
    expect(heap.values).toEqual([45]);
    const uptime = collector();
    callbacks.get('process.uptime')!(uptime.obs);
    expect(uptime.values).toEqual([42]);
  });

  it('cpu utilization skips the first tick, reports deltas and clamps to [0, 1]', () => {
    const runtime = loadFresh();
    const { meter, callbacks } = stubMeter();
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const cpuSpy = jest.spyOn(process, 'cpuUsage');

    runtime.initRuntimeMetrics(meter);
    const cpu = callbacks.get('process.cpu.utilization')!;

    cpuSpy.mockReturnValueOnce({ user: 0, system: 0 } as NodeJS.CpuUsage);
    const first = collector();
    cpu(first.obs);
    expect(first.values).toEqual([]);

    // 500ms of CPU time over a 1s wall window = 0.5.
    now = 2_000;
    cpuSpy.mockReturnValueOnce({ user: 400_000, system: 100_000 } as never);
    const second = collector();
    cpu(second.obs);
    expect(second.values).toEqual([0.5]);

    // A huge delta is clamped to 1.0.
    now = 3_000;
    cpuSpy.mockReturnValueOnce({ user: 10_000_000, system: 0 } as never);
    const third = collector();
    cpu(third.obs);
    expect(third.values).toEqual([1]);

    // A negative delta (clock/counter reset) clamps to 0.
    now = 4_000;
    cpuSpy.mockReturnValueOnce({ user: 0, system: 0 } as never);
    const fourth = collector();
    cpu(fourth.obs);
    expect(fourth.values).toEqual([0]);

    // Non-finite readings are skipped rather than observed.
    now = 5_000;
    cpuSpy.mockReturnValueOnce({ user: Number.NaN, system: 0 } as never);
    const fifth = collector();
    cpu(fifth.obs);
    expect(fifth.values).toEqual([]);
  });

  it('event-loop delay observes finite means, resets, and skips NaN windows', () => {
    const runtime = loadFresh();
    const { meter, callbacks } = stubMeter();
    runtime.initRuntimeMetrics(meter);
    const delay = callbacks.get('node.eventloop.delay')!;

    mockMonitor.mean = 12_500_000;
    const first = collector();
    delay(first.obs);
    expect(first.values).toEqual([12.5]);
    expect(mockMonitor.reset).toHaveBeenCalledTimes(1);

    mockMonitor.mean = Number.NaN;
    const empty = collector();
    delay(empty.obs);
    expect(empty.values).toEqual([]);
    expect(mockMonitor.reset).toHaveBeenCalledTimes(1);
  });

  it('event-loop callback observes nothing after shutdown clears the monitor', () => {
    const runtime = loadFresh();
    const { meter, callbacks } = stubMeter();
    runtime.initRuntimeMetrics(meter);
    const delay = callbacks.get('node.eventloop.delay')!;
    runtime.shutdownRuntimeMetrics();

    mockMonitor.mean = 5_000_000;
    const { values, obs } = collector();
    delay(obs);
    expect(values).toEqual([]);
  });

  it('degrades quietly when monitorEventLoopDelay is unavailable', () => {
    const runtime = loadFresh();
    mockMonitorEventLoopDelay.mockImplementationOnce(() => {
      throw new Error('unsupported');
    });
    const { meter, callbacks } = stubMeter();

    expect(() => runtime.initRuntimeMetrics(meter)).not.toThrow();
    expect([...callbacks.keys()]).toEqual(
      GAUGE_NAMES.filter((name) => name !== 'node.eventloop.delay'),
    );
    expect(mockMonitor.enable).not.toHaveBeenCalled();
  });
});
