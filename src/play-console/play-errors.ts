import { BadGatewayException, HttpException, HttpStatus } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { PlayApiError, PlayUnavailableError } from './play-http';

/** Turns a Google failure into what staff see (409/422 for a refused change, else 502); anything else is re-thrown. */
export function asPlayBadGateway(error: unknown): unknown {
  if (!(error instanceof PlayUnavailableError)) return error;
  // Google reached and refused the change itself (bad release, conflicting edit).
  if (
    error instanceof PlayApiError &&
    (error.status === 400 || error.status === 409)
  ) {
    return new HttpException(
      {
        error_code: ErrorCode.PLAY_UPSTREAM_ERROR,
        message:
          error.status === 409
            ? 'Google Play is busy with another change. Refresh and try again.'
            : 'Google Play refused this change. Check the release in Play Console.',
      },
      error.status === 409
        ? HttpStatus.CONFLICT
        : HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
  const denied =
    error instanceof PlayApiError &&
    (error.status === 401 || error.status === 403);
  return new BadGatewayException({
    error_code: ErrorCode.PLAY_UPSTREAM_ERROR,
    message: denied
      ? "The Play account isn't allowed to do this. Check its permissions in Play Console."
      : "Can't reach Google Play right now. Try again in a minute.",
  });
}
