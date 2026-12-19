import {
  TelemetryShutdown,
  addRequestMetricsHooks,
  getAppMetrics,
  initTelemetry,
  isTelemetryEnabled,
  parseOtlpHeaders,
  shutdownTelemetry,
} from './index';

describe('parseOtlpHeaders', () => {
  it('returns an empty header map for a missing, empty or blank value', () => {
    expect(parseOtlpHeaders(undefined)).toEqual({});
    expect(parseOtlpHeaders('')).toEqual({});
    expect(parseOtlpHeaders('   ')).toEqual({});
  });

  it('parses Authorization=Basic <base64> and URL-decodes the portal value', () => {
    expect(parseOtlpHeaders('Authorization=Basic%20dXNlcjpwYXNz')).toEqual({
      Authorization: 'Basic dXNlcjpwYXNz',
    });
  });

  it('accepts a raw unencoded value with a literal space', () => {
    expect(parseOtlpHeaders('Authorization=Basic abc')).toEqual({
      Authorization: 'Basic abc',
    });
  });

  it('splits multiple comma-separated headers and trims key and value', () => {
    expect(
      parseOtlpHeaders(' X-Tenant = acme , Authorization=Basic%20abc '),
    ).toEqual({ 'X-Tenant': 'acme', Authorization: 'Basic abc' });
  });

  it('keeps "=" characters inside the value after the first separator', () => {
    expect(parseOtlpHeaders('token=a=b=c')).toEqual({ token: 'a=b=c' });
  });

  it('skips pairs without "=" and pairs with a blank key or value', () => {
    expect(parseOtlpHeaders('broken,=value,emptied=,  =  ,ok=1,,')).toEqual({
      ok: '1',
    });
  });

  it('keeps the raw value when percent-decoding fails', () => {
    expect(parseOtlpHeaders('token=100%ZZ')).toEqual({ token: '100%ZZ' });
  });
});

describe('telemetry barrel exports', () => {
  it('exposes the public telemetry functions and shutdown hook', () => {
    expect(typeof initTelemetry).toBe('function');
    expect(typeof shutdownTelemetry).toBe('function');
    expect(typeof isTelemetryEnabled).toBe('function');
    expect(typeof addRequestMetricsHooks).toBe('function');
    expect(typeof getAppMetrics).toBe('function');
    expect(typeof parseOtlpHeaders).toBe('function');
    expect(typeof TelemetryShutdown).toBe('function');
  });
});
