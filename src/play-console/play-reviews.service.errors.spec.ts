import { InternalServerErrorException, Logger } from '@nestjs/common';
import { ErrorCode } from '../common/enums/error-code.enum';
import { ReviewsQueryDto } from './dto/reviews-query.dto';
import { PlayReviewsService } from './play-reviews.service';

function builder(
  result: { data?: unknown; error?: unknown },
  calls: Array<[string, unknown[]]>,
) {
  const b: Record<string, unknown> = {};
  for (const method of [
    'select',
    'order',
    'limit',
    'in',
    'is',
    'not',
    'eq',
    'ilike',
    'or',
    'gte',
  ]) {
    b[method] = (...args: unknown[]) => {
      calls.push([method, args]);
      return b;
    };
  }
  b.then = (
    resolve: (v: unknown) => unknown,
    reject?: (e: unknown) => unknown,
  ) =>
    Promise.resolve({
      data: result.data ?? null,
      error: result.error ?? null,
    }).then(resolve, reject);
  return b;
}

function make(results: Array<{ data?: unknown; error?: unknown }>) {
  const calls: Array<[string, unknown[]]> = [];
  let call = 0;
  const from = jest.fn(() => {
    const result = results[call];
    call += 1;
    if (!result) throw new Error(`unexpected query ${call}`);
    return builder(result, calls);
  });
  const service = new PlayReviewsService(
    { createAdmin: () => ({ from }) } as never,
    { accessToken: jest.fn(), forgetToken: jest.fn() } as never,
  );
  return { service, calls };
}

describe('PlayReviewsService list edge cases', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('filters reviews by the requested star ratings', async () => {
    const { service, calls } = make([
      { data: [], error: null },
      { data: [], error: null },
    ]);

    await service.list(Object.assign(new ReviewsQueryDto(), { stars: '1,5' }));

    expect(calls.find(([method]) => method === 'in')).toEqual([
      'in',
      ['star_rating', [1, 5]],
    ]);
  });

  it('maps a page read failure to a 500 and logs it', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service } = make([{ data: null, error: { code: '08006' } }]);

    const error = await service
      .list(new ReviewsQueryDto())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to read reviews',
    });
    expect(logger).toHaveBeenCalledWith('Reading reviews failed', {
      error: { code: '08006' },
    });
  });

  it('maps a summary read failure to the same 500 and logs which read failed', async () => {
    const logger = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const { service } = make([
      { data: [], error: null },
      { data: null, error: { code: '57014' } },
    ]);

    const error = await service
      .list(new ReviewsQueryDto())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect((error as InternalServerErrorException).getResponse()).toEqual({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to read reviews',
    });
    expect(logger).toHaveBeenCalledWith('Reading review summary failed', {
      error: { code: '57014' },
    });
  });
});
