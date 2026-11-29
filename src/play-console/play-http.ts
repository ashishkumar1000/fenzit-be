import { Logger } from '@nestjs/common';

/** Package id of the Android app on Google Play. */
export const PLAY_PACKAGE_NAME = 'com.fenzit';

export const PUBLISHER_API =
  'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
export const REPORTING_API =
  'https://playdeveloperreporting.googleapis.com/v1beta1';

const REQUEST_TIMEOUT_MS = 8_000;
const logger = new Logger('PlayHttp');

/** Google Play could not give a trustworthy answer. Callers must refuse, not guess. */
export class PlayUnavailableError extends Error {}

/** Google answered with an HTTP error. `status` lets callers map 404/409 etc. */
export class PlayApiError extends PlayUnavailableError {
  constructor(readonly status: number) {
    super(`Google Play returned HTTP ${status}`);
  }
}

/** One HTTP call with a timeout. Any failure becomes PlayUnavailableError. */
export async function playRequest<T = unknown>(
  url: string,
  init: RequestInit = {},
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    logger.warn(`Google Play call failed: ${(cause as Error).name}`);
    throw new PlayUnavailableError('Google Play did not answer in time');
  }
  if (!res.ok) {
    // Status only: the body can echo request details, so it is not logged.
    logger.warn(`Google Play call returned HTTP ${res.status}`);
    throw new PlayApiError(res.status);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  try {
    return (text ? JSON.parse(text) : undefined) as T;
  } catch {
    // e.g. a captive-portal HTML page answered with 200.
    throw new PlayUnavailableError(
      'Google Play returned a body that is not JSON',
    );
  }
}
