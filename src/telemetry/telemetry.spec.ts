import { Logger } from '@nestjs/common';

const mockSetLogger = jest.fn();
const mockGetMeter = jest.fn();
const mockProviderCtor = jest.fn();
const mockProviderShutdown = jest.fn();
const mockReaderCtor = jest.fn();
const mockExporterCtor = jest.fn();
const mockResource = jest.fn();
const mockInitAppMetrics = jest.fn();
const mockResetAppMetrics = jest.fn();
const mockInitDomainMetrics = jest.fn();
const mockResetDomainMetrics = jest.fn();
const mockResetDbPoolStats = jest.fn();
const mockInitRuntimeMetrics = jest.fn();
const mockShutdownRuntimeMetrics = jest.fn();

jest.mock('@opentelemetry/api', () => ({
  diag: { setLogger: (...args: unknown[]) => mockSetLogger(...args) },
  DiagConsoleLogger: class {},
  DiagLogLevel: { ERROR: 50 },
}));
jest.mock('@opentelemetry/sdk-metrics', () => ({
  MeterProvider: class {
    constructor(options: unknown) {
      mockProviderCtor(options);
    }
    getMeter(name: string) {
      return mockGetMeter(name);
    }
    shutdown(options: unknown) {
      return mockProviderShutdown(options);
    }
  },
  PeriodicExportingMetricReader: class {
    constructor(options: unknown) {
      mockReaderCtor(options);
    }
  },
}));
jest.mock('@opentelemetry/exporter-metrics-otlp-http', () => ({
  OTLPMetricExporter: class {
    constructor(options: unknown) {
      mockExporterCtor(options);
    }
  },
}));
jest.mock('@opentelemetry/resources', () => ({
  resourceFromAttributes: (attrs: unknown) => mockResource(attrs),
}));
jest.mock('./app-metrics', () => ({
  initAppMetrics: (...args: unknown[]) => mockInitAppMetrics(...args),
  resetAppMetrics: () => mockResetAppMetrics(),
}));
jest.mock('./domain-metrics', () => ({
  initDomainMetrics: (...args: unknown[]) => mockInitDomainMetrics(...args),
  resetDomainMetrics: () => mockResetDomainMetrics(),
  resetDbPoolStats: () => mockResetDbPoolStats(),
}));
jest.mock('./runtime-metrics', () => ({
  initRuntimeMetrics: (...args: unknown[]) => mockInitRuntimeMetrics(...args),
  shutdownRuntimeMetrics: () => mockShutdownRuntimeMetrics(),
}));

import {
  TelemetryShutdown,
  initTelemetry,
  isTelemetryEnabled,
  shutdownTelemetry,
} from './telemetry';

const ENV_KEYS = [
  'OTEL_SDK_DISABLED',
  'NODE_ENV',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_EXPORT_INTERVAL_MS',
  'RENDER_GIT_COMMIT',
] as const;

const savedEnv: Record<string, string | undefined> = {};

function setEnabledEnv(): void {
  process.env['NODE_ENV'] = 'production';
  process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = 'https://otlp.example/otlp///';
  process.env['OTEL_EXPORTER_OTLP_HEADERS'] = 'Authorization=Basic%20token';
  process.env['RENDER_GIT_COMMIT'] = 'abcdef1234567890';
  delete process.env['OTEL_SDK_DISABLED'];
  delete process.env['OTEL_EXPORT_INTERVAL_MS'];
}

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  jest.clearAllMocks();
  mockGetMeter.mockImplementation(() => ({ meter: 'fenzit' }));
  mockProviderShutdown.mockResolvedValue(undefined);
  mockResource.mockImplementation((attrs: unknown) => ({ attrs }));
});

afterEach(async () => {
  await shutdownTelemetry();
  jest.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('isTelemetryEnabled', () => {
  it('is enabled only in production with an http(s) endpoint', () => {
    setEnabledEnv();
    expect(isTelemetryEnabled()).toBe(true);
    process.env['NODE_ENV'] = 'development';
    expect(isTelemetryEnabled()).toBe(false);
    delete process.env['NODE_ENV'];
    expect(isTelemetryEnabled()).toBe(false);
  });

  it('rejects a missing, blank, or non-http endpoint', () => {
    setEnabledEnv();
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = '   ';
    expect(isTelemetryEnabled()).toBe(false);
    process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = 'grpc://otlp.example/otlp';
    expect(isTelemetryEnabled()).toBe(false);
    delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
    expect(isTelemetryEnabled()).toBe(false);
  });

  it('honours the OTEL_SDK_DISABLED kill switch in production', () => {
    setEnabledEnv();
    process.env['OTEL_SDK_DISABLED'] = ' true ';
    expect(isTelemetryEnabled()).toBe(false);
    process.env['OTEL_SDK_DISABLED'] = 'TRUE';
    expect(isTelemetryEnabled()).toBe(true);
  });
});

describe('initTelemetry', () => {
  it('stays off without touching the SDK when telemetry is disabled', async () => {
    process.env['NODE_ENV'] = 'test';
    await expect(initTelemetry()).resolves.toBe(false);
    expect(mockProviderCtor).not.toHaveBeenCalled();
    expect(mockExporterCtor).not.toHaveBeenCalled();
  });

  it('starts the OTLP exporter with trimmed endpoint, parsed headers and resource attributes', async () => {
    setEnabledEnv();
    await expect(initTelemetry()).resolves.toBe(true);

    expect(mockExporterCtor).toHaveBeenCalledWith({
      url: 'https://otlp.example/otlp/v1/metrics',
      headers: { Authorization: 'Basic token' },
      timeoutMillis: 10_000,
    });
    expect(mockReaderCtor).toHaveBeenCalledWith(
      expect.objectContaining({ exportIntervalMillis: 30_000 }),
    );
    expect(mockProviderCtor).toHaveBeenCalledWith({
      resource: {
        attrs: {
          'service.name': 'fenzit-be',
          'deployment.environment.name': 'production',
          'service.version': 'abcdef1',
        },
      },
      readers: [expect.anything()],
    });
    expect(mockGetMeter).toHaveBeenCalledWith('fenzit.telemetry');
    expect(mockInitAppMetrics).toHaveBeenCalledWith({ meter: 'fenzit' });
    expect(mockInitRuntimeMetrics).toHaveBeenCalledWith({ meter: 'fenzit' });
    expect(mockInitDomainMetrics).toHaveBeenCalledWith({ meter: 'fenzit' });
    expect(mockSetLogger).toHaveBeenCalledTimes(1);
  });

  it('omits service.version when RENDER_GIT_COMMIT is absent', async () => {
    setEnabledEnv();
    delete process.env['RENDER_GIT_COMMIT'];
    await initTelemetry();
    const attrs = mockResource.mock.calls[0][0] as Record<string, string>;
    expect(attrs).toEqual({
      'service.name': 'fenzit-be',
      'deployment.environment.name': 'production',
    });
  });

  it('warns when the headers are empty so exports would fail auth', async () => {
    setEnabledEnv();
    delete process.env['OTEL_EXPORTER_OTLP_HEADERS'];
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    await initTelemetry();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('OTEL_EXPORTER_OTLP_HEADERS is empty'),
    );
  });

  it('is idempotent: a second init reuses the running provider', async () => {
    setEnabledEnv();
    await expect(initTelemetry()).resolves.toBe(true);
    await expect(initTelemetry()).resolves.toBe(true);
    expect(mockProviderCtor).toHaveBeenCalledTimes(1);
    expect(mockExporterCtor).toHaveBeenCalledTimes(1);
  });

  it('logs and tears down a half-built provider on failure', async () => {
    setEnabledEnv();
    mockGetMeter.mockImplementationOnce(() => {
      throw new Error('meter boom');
    });
    const errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    await expect(initTelemetry()).resolves.toBe(false);

    expect(mockProviderShutdown).toHaveBeenCalledWith({
      timeoutMillis: 10_000,
    });
    expect(mockResetAppMetrics).toHaveBeenCalled();
    expect(mockResetDomainMetrics).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to start telemetry — continuing without metrics',
      expect.stringContaining('meter boom'),
    );
  });

  it.each([
    ['undefined (default)', undefined, 30_000],
    ['the minimum boundary', '1000', 1_000],
    ['the maximum boundary', '3600000', 3_600_000],
    ['below the clamp', '999', 30_000],
    ['above the clamp', '3600001', 30_000],
    ['not a number', 'soon', 30_000],
    ['a valid custom interval', '5000', 5_000],
  ])(
    'clamps OTEL_EXPORT_INTERVAL_MS %s to %dms',
    async (_label, raw, expected) => {
      setEnabledEnv();
      if (raw !== undefined) process.env['OTEL_EXPORT_INTERVAL_MS'] = raw;
      await initTelemetry();
      expect(mockReaderCtor.mock.calls[0][0]).toMatchObject({
        exportIntervalMillis: expected,
      });
    },
  );
});

describe('shutdownTelemetry', () => {
  it('is safe when telemetry never started', async () => {
    await expect(shutdownTelemetry()).resolves.toBeUndefined();
    expect(mockShutdownRuntimeMetrics).toHaveBeenCalled();
    expect(mockResetDomainMetrics).toHaveBeenCalled();
    expect(mockResetDbPoolStats).toHaveBeenCalled();
    expect(mockProviderShutdown).not.toHaveBeenCalled();
  });

  it('flushes the provider and allows a fresh init afterwards', async () => {
    setEnabledEnv();
    await initTelemetry();
    await shutdownTelemetry();
    expect(mockProviderShutdown).toHaveBeenCalledWith({
      timeoutMillis: 10_000,
    });

    await shutdownTelemetry();
    expect(mockProviderShutdown).toHaveBeenCalledTimes(1);

    await initTelemetry();
    expect(mockProviderCtor).toHaveBeenCalledTimes(2);
  });
});

describe('TelemetryShutdown lifecycle hook', () => {
  it('awaits shutdown of the active provider', async () => {
    setEnabledEnv();
    await initTelemetry();
    await new TelemetryShutdown().onApplicationShutdown();
    expect(mockProviderShutdown).toHaveBeenCalledTimes(1);
  });

  it('logs and swallows a shutdown failure', async () => {
    setEnabledEnv();
    await initTelemetry();
    mockProviderShutdown.mockRejectedValueOnce(new Error('flush failed'));
    const errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);

    await expect(
      new TelemetryShutdown().onApplicationShutdown(),
    ).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      'Telemetry shutdown failed',
      expect.stringContaining('flush failed'),
    );
  });
});
