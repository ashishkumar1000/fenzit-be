import { HttpException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ReplyDto } from './dto/reply.dto';
import { ReviewsQueryDto } from './dto/reviews-query.dto';
import { RolloutDto } from './dto/rollout.dto';
import { PlayReviewsService } from './play-reviews.service';
import { PlayApiError } from './play-http';

/** A chainable stand-in for the supabase query builder; records every call. */
function builder(result: unknown, log: Array<[string, unknown[]]>) {
  const b: Record<string, unknown> = {};
  for (const m of [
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
    'update',
  ])
    b[m] = (...a: unknown[]) => {
      log.push([m, a]);
      return b;
    };
  b.maybeSingle = () => Promise.resolve(result);
  b.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res);
  return b;
}

function make(
  opts: {
    page?: unknown[];
    summary?: unknown[];
    found?: unknown;
    auditError?: unknown;
    updateError?: unknown;
  } = {},
) {
  const log: Array<[string, unknown[]]> = [];
  const rpc = jest.fn().mockResolvedValue({ error: opts.auditError ?? null });
  let call = 0;
  const from = jest.fn(() => {
    call += 1;
    if (opts.found !== undefined && call === 1)
      return builder({ data: opts.found, error: null }, log);
    if (opts.found !== undefined)
      return builder({ error: opts.updateError ?? null }, log);
    return builder(
      {
        data: call === 1 ? (opts.page ?? []) : (opts.summary ?? []),
        error: null,
      },
      log,
    );
  });
  const auth = {
    accessToken: jest.fn().mockResolvedValue('tok'),
    forgetToken: jest.fn(),
  };
  const svc = new PlayReviewsService(
    { createAdmin: () => ({ from, rpc }) } as never,
    auth as never,
  );
  return { svc, log, rpc, auth, from };
}
const row = (id: string, at: string) => ({
  review_id: id,
  review_updated_at: at,
});
const q = (o: Partial<ReviewsQueryDto> = {}) =>
  Object.assign(new ReviewsQueryDto(), o);

describe('PlayReviewsService.list', () => {
  it('pages: asks for limit+1, returns limit rows and a cursor that decodes back', async () => {
    const page = [
      row('a', '2026-11-03T00:00:00Z'),
      row('b', '2026-11-02T00:00:00Z'),
      row('c', '2026-11-01T00:00:00Z'),
    ];
    const { svc, log } = make({ page });
    const res = await svc.list(q({ limit: 2 }));
    expect(log.find(([m]) => m === 'limit')![1]).toEqual([3]);
    expect(res.items.map((r) => r.review_id)).toEqual(['a', 'b']);
    const [at, id] = JSON.parse(
      Buffer.from(res.nextCursor!, 'base64url').toString(),
    ) as string[];
    expect([at, id]).toEqual(['2026-11-02T00:00:00Z', 'b']);
  });
  it('no cursor on the last page', async () => {
    const { svc } = make({ page: [row('a', '2026-11-03T00:00:00Z')] });
    expect((await svc.list(q({ limit: 2 }))).nextCursor).toBeNull();
  });
  it('summary: count, one-decimal average, unreplied, per-star buckets', async () => {
    const summary = [
      { star_rating: 5, reply_text: null },
      { star_rating: 4, reply_text: 'x' },
      { star_rating: 4, reply_text: null },
    ];
    const res = await make({ summary }).svc.list(q());
    expect(res.summary).toEqual({
      count: 3,
      avgStars: 4.3,
      unreplied: 2,
      byStar: [0, 0, 0, 2, 1],
    });
  });
  it('empty history: count 0, avg null (not NaN)', async () => {
    expect((await make().svc.list(q())).summary).toEqual({
      count: 0,
      avgStars: null,
      unreplied: 0,
      byStar: [0, 0, 0, 0, 0],
    });
  });
  it('search text cannot add wildcards or break the filter', async () => {
    const { svc, log } = make();
    await svc.list(q({ q: '50%_off*,(x)"\\' }));
    const arg = log.find(([m]) => m === 'ilike')![1][1] as string;
    expect(arg).toMatch(/^%[^%_*,()"\\]*%$/);
  });
  it('replied=false → reply_text is null; replied=true → not null', async () => {
    const a = make();
    await a.svc.list(q({ replied: false }));
    expect(a.log.some(([m, x]) => m === 'is' && x[0] === 'reply_text')).toBe(
      true,
    );
    const b = make();
    await b.svc.list(q({ replied: true }));
    expect(b.log.some(([m, x]) => m === 'not' && x[0] === 'reply_text')).toBe(
      true,
    );
  });
  it.each([
    'not-base64!!',
    Buffer.from('[1,2]').toString('base64url'),
    Buffer.from(JSON.stringify(['2026-11-02T00:00:00Z', 'a"b'])).toString(
      'base64url',
    ),
    Buffer.from(JSON.stringify(['x),or(1=1', 'a'])).toString('base64url'),
  ])('a bad or hostile cursor is refused with 422: %s', async (cursor) => {
    const err = await make()
      .svc.list(q({ cursor }))
      .catch((e: unknown) => e);
    expect((err as HttpException).getStatus()).toBe(422);
  });
  it('a review id with PostgREST characters survives the cursor round trip', async () => {
    const id = 'gp:AOqpTOE(abc),x';
    const cursor = Buffer.from(
      JSON.stringify(['2026-11-02T00:00:00Z', id]),
    ).toString('base64url');
    const { svc, log } = make();
    await svc.list(q({ cursor }));
    expect(String(log.find(([m]) => m === 'or')![1][0])).toContain(
      `review_id.lt."${id}"`,
    );
  });
});

describe('PlayReviewsService.reply', () => {
  const ok = () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response('{}', { status: 200 })) as never;
  };
  it('unknown review → 404 and Google is never called', async () => {
    global.fetch = jest.fn() as never;
    const { svc } = make({ found: null });
    await expect(svc.reply('u1', 'nope', 'hi')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it('sends the reply to Google, saves our copy, audits who and whether it was an edit (never the text)', async () => {
    ok();
    const { svc, rpc } = make({
      found: { review_id: 'r1', star_rating: 2, reply_text: 'old' },
    });
    const res = await svc.reply('u1', 'r1', 'new text');
    expect(res.replyText).toBe('new text');
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(url).toContain('/reviews/r1:reply');
    expect(JSON.parse(String(init.body))).toEqual({ replyText: 'new text' });
    expect(rpc).toHaveBeenCalledWith(
      'write_audit_row',
      expect.objectContaining({
        p_actor: 'u1',
        p_action: 'play.review.reply',
        p_details: { reviewId: 'r1', stars: 2, edited: true },
      }),
    );
    expect(JSON.stringify(rpc.mock.calls)).not.toContain('new text');
  });
  it('a review id is URL-encoded into the Google path', async () => {
    ok();
    await make({
      found: { review_id: 'gp:a/b', star_rating: 5, reply_text: null },
    }).svc.reply('u', 'gp:a/b', 'x');
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toContain(
      'gp%3Aa%2Fb:reply',
    );
  });
  it('Google 404 → our 404 message; nothing saved or audited', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response('', { status: 404 })) as never;
    const { svc, rpc } = make({
      found: { review_id: 'r', star_rating: 5, reply_text: null },
    });
    const err = await svc.reply('u', 'r', 'x').catch((e: unknown) => e);
    expect((err as HttpException).getStatus()).toBe(404);
    expect(rpc).not.toHaveBeenCalled();
  });
  it('Google 401 clears the cached token and answers 502', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response('', { status: 401 })) as never;
    const { svc, auth } = make({
      found: { review_id: 'r', star_rating: 5, reply_text: null },
    });
    const err = await svc.reply('u', 'r', 'x').catch((e: unknown) => e);
    expect((err as HttpException).getStatus()).toBe(502);
    expect(auth.forgetToken).toHaveBeenCalled();
    expect(PlayApiError).toBeDefined();
  });
  it('the reply is live: a failed local copy or audit row does not fail the request', async () => {
    ok();
    const { svc } = make({
      found: { review_id: 'r', star_rating: 5, reply_text: null },
      updateError: { m: 1 },
      auditError: { m: 1 },
    });
    await expect(svc.reply('u', 'r', 'x')).resolves.toMatchObject({
      replyText: 'x',
    });
  });
});

const errorsOf = async (cls: new () => object, plain: object) =>
  (await validate(plainToInstance(cls, plain))).flatMap((e) =>
    Object.keys(e.constraints ?? {}),
  );

describe('ReplyDto', () => {
  it.each([['a'], ['x'.repeat(350)], ['line one\nline two']])(
    'accepts %#',
    async (replyText) => {
      expect(await errorsOf(ReplyDto, { replyText })).toEqual([]);
    },
  );
  it.each([
    [''],
    ['   '],
    ['x'.repeat(351)],
    ['bad\u0007bell'],
    ['tab\there'],
    [123 as never],
  ])('rejects %#', async (replyText) => {
    expect((await errorsOf(ReplyDto, { replyText })).length).toBeGreaterThan(0);
  });
  it('trims before counting (350 + spaces is fine)', async () => {
    expect(
      await errorsOf(ReplyDto, { replyText: `  ${'x'.repeat(350)}  ` }),
    ).toEqual([]);
  });
});

describe('ReviewsQueryDto', () => {
  it.each([
    [{}],
    [{ stars: '1,5' }],
    [{ replied: 'false' }],
    [{ limit: '100' }],
    [{ versionCode: '10410' }],
  ])('accepts %j', async (p) => {
    expect(await errorsOf(ReviewsQueryDto, p)).toEqual([]);
  });
  it.each([
    [{ stars: '0' }],
    [{ stars: '6' }],
    [{ stars: '1,1,1,1,1,1' }],
    [{ stars: '1;drop' }],
    [{ limit: '0' }],
    [{ limit: '101' }],
    [{ versionCode: '0' }],
    [{ versionCode: '2147483648' }],
    [{ q: 'x'.repeat(101) }],
    [{ replied: 'maybe' }],
  ])('rejects %j', async (p) => {
    expect((await errorsOf(ReviewsQueryDto, p)).length).toBeGreaterThan(0);
  });
});

describe('RolloutDto', () => {
  const base = { action: 'set_fraction', expectedVersionCode: 10410 };
  it.each([
    [{ ...base, userFraction: 0.01 }],
    [{ ...base, userFraction: 0.99 }],
    [{ action: 'halt', expectedVersionCode: 1 }],
  ])('accepts %j', async (p) => {
    expect(await errorsOf(RolloutDto, p)).toEqual([]);
  });
  it.each([
    [{ ...base, userFraction: 0 }],
    [{ ...base, userFraction: 1 }],
    [{ ...base, userFraction: 0.5, expectedVersionCode: 0 }],
    [{ ...base, expectedVersionCode: 1.5 }],
    [{ action: 'delete', expectedVersionCode: 1 }],
    [{ action: 'halt' }],
  ])('rejects %j', async (p) => {
    expect((await errorsOf(RolloutDto, p)).length).toBeGreaterThan(0);
  });
});
