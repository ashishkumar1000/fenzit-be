import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../../common/enums/error-code.enum';

/** Q-4: about 30 parse or validate calls a minute per company. */
export const IMPORT_CHECKS_PER_MINUTE = 30;
const WINDOW_MS = 60_000;

/**
 * Per-company fixed-window counter for parse and validate (Q-4).
 * shortcut: in-memory, per process. Two instances each allow 30/min, and a
 * restart resets the count. Upgrade to a shared store (Redis or a DB row) if
 * fenzit-be runs as more than one instance.
 */
export class ImportCheckLimiter {
  private readonly hits = new Map<string, { start: number; count: number }>();

  /** Throws 429 with plain copy when the company is over the limit. */
  consume(tenantId: string, now = Date.now()): void {
    // Drop finished windows now and then, so the map does not grow for the life of the process.
    if (this.hits.size > 1000) {
      for (const [id, e] of this.hits)
        if (now - e.start >= WINDOW_MS) this.hits.delete(id);
    }
    const entry = this.hits.get(tenantId);
    if (!entry || now - entry.start >= WINDOW_MS) {
      this.hits.set(tenantId, { start: now, count: 1 });
      return;
    }
    if (entry.count >= IMPORT_CHECKS_PER_MINUTE) {
      throw new HttpException(
        {
          error_code: ErrorCode.RATE_LIMIT_EXCEEDED,
          message:
            'You are uploading files too quickly. Please wait one minute and try again.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    entry.count += 1;
  }
}
