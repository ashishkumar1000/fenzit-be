import { HttpException } from '@nestjs/common';
import {
  IMPORT_CHECKS_PER_MINUTE,
  ImportCheckLimiter,
} from './import-rate-limit';

describe('ImportCheckLimiter — per-company fixed window', () => {
  it('allows 30 checks a minute and refuses the 31st with 429 RATE_LIMIT_EXCEEDED', () => {
    const limiter = new ImportCheckLimiter();

    for (let i = 0; i < IMPORT_CHECKS_PER_MINUTE; i += 1) {
      expect(() => limiter.consume('tenant-A', 1_000)).not.toThrow();
    }

    let thrown: unknown;
    try {
      limiter.consume('tenant-A', 1_000);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(HttpException);
    expect((thrown as HttpException).getStatus()).toBe(429);
    expect((thrown as HttpException).getResponse()).toMatchObject({
      error_code: 'RATE_LIMIT_EXCEEDED',
      message:
        'You are uploading files too quickly. Please wait one minute and try again.',
    });
  });

  it('counts each company on its own window', () => {
    const limiter = new ImportCheckLimiter();
    for (let i = 0; i < IMPORT_CHECKS_PER_MINUTE; i += 1) {
      limiter.consume('tenant-A', 1_000);
    }

    expect(() => limiter.consume('tenant-B', 1_000)).not.toThrow();
    expect(() => limiter.consume('tenant-A', 1_000)).toThrow(HttpException);
  });

  it('stays blocked until the full 60 seconds pass, then opens a fresh window', () => {
    const limiter = new ImportCheckLimiter();
    for (let i = 0; i < IMPORT_CHECKS_PER_MINUTE; i += 1) {
      limiter.consume('tenant-A', 5_000);
    }

    expect(() => limiter.consume('tenant-A', 64_999)).toThrow(HttpException);
    expect(() => limiter.consume('tenant-A', 65_000)).not.toThrow();
  });

  it('drops finished windows once the map is large, keeping a recent window intact', () => {
    const limiter = new ImportCheckLimiter();
    for (let i = 0; i < 1_000; i += 1) {
      limiter.consume(`old-${i}`, 0);
    }
    limiter.consume('recent', 60_000);
    // The map is now over 1000 rows: this call prunes the expired windows
    // without dropping the company whose window is still open.
    limiter.consume('other', 60_000);
    const hits = (
      limiter as unknown as {
        hits: Map<string, { start: number; count: number }>;
      }
    ).hits;
    expect(hits.size).toBe(2);
    expect(hits.has('old-0')).toBe(false);
    expect(hits.has('old-999')).toBe(false);
    expect(hits.has('recent')).toBe(true);
    expect(hits.has('other')).toBe(true);
    for (let i = 0; i < IMPORT_CHECKS_PER_MINUTE - 1; i += 1) {
      limiter.consume('recent', 60_001);
    }

    expect(() => limiter.consume('recent', 60_001)).toThrow(HttpException);
  });
});
