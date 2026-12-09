import {
  CORRELATION_HEADER,
  SESSION_HEADER,
} from '../correlation/correlation-headers';
import {
  buildCorsOptions,
  CORS_ALLOWED_HEADERS,
  CORS_EXPOSED_HEADERS,
} from './cors-options';

describe('buildCorsOptions', () => {
  it('matches only the exact origins it was given', () => {
    const options = buildCorsOptions(['https://fenzit.com']);

    expect(options.origin).toEqual(['https://fenzit.com']);
  });

  it('never uses a wildcard or a reflecting origin function', () => {
    const options = buildCorsOptions(['https://fenzit.com']);

    expect(options.origin).not.toBe('*');
    expect(typeof options.origin).not.toBe('function');
    expect(options.origin).not.toContain('*');
  });

  it('copies the origin list so a later change to the input does not widen the policy', () => {
    const input = ['https://fenzit.com'];
    const options = buildCorsOptions(input);

    input.push('https://evil.example');

    expect(options.origin).toEqual(['https://fenzit.com']);
  });

  it('turns credentials off, because auth is a bearer token, not cookies', () => {
    expect(buildCorsOptions(['https://fenzit.com']).credentials).toBe(false);
  });

  it('allows every header the web app sends, so no call fails its preflight', () => {
    // Pinned exactly, not with arrayContaining: a header that silently falls
    // out of the list breaks a real request (the browser refuses the whole
    // call) and this assertion is what catches it. Keep in step with
    // fenzit-web: services/api.ts sends the correlation and session ids plus
    // X-Client-Channel (dev server only, listed here in the constant's
    // lower-case wire form — names are case-insensitive), features/admin/
    // adminApi.ts sends X-Client, and bulkImport/importApi.ts sends
    // X-Company-Id and X-Idempotency-Key.
    expect(CORS_ALLOWED_HEADERS).toEqual([
      'Authorization',
      'Content-Type',
      CORRELATION_HEADER,
      SESSION_HEADER,
      'x-idempotency-key',
      'X-Company-Id',
      'X-Client',
      'x-client-channel',
    ]);

    const allowed =
      buildCorsOptions(['https://fenzit.com']).allowedHeaders ?? [];

    expect(allowed).toEqual(CORS_ALLOWED_HEADERS);
  });

  it('exposes only Retry-After, the correlation id and the ESIC download headers', () => {
    expect(CORS_EXPOSED_HEADERS).toEqual([
      'Retry-After',
      CORRELATION_HEADER,
      'Content-Disposition',
      'X-Esi-Mc-Rows',
      'X-Esi-Mc-Warnings',
    ]);
  });

  it('allows every verb the controllers declare, including PUT, PATCH and DELETE', () => {
    const methods = buildCorsOptions(['https://fenzit.com']).methods;

    expect(methods).toEqual(
      expect.arrayContaining(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    );
  });

  it('caches the preflight for 10 minutes', () => {
    expect(buildCorsOptions(['https://fenzit.com']).maxAge).toBe(600);
  });
});
