import { fetchAnomalies } from './anomalies.fetcher';
import { fetchIssues } from './issues.fetcher';
import { fetchTracks } from './tracks.fetcher';
import { fetchVitals } from './vitals.fetcher';
import { metricOf, dimensionOf, shiftDays, dateKey } from './reporting';
import { ReviewsFetcher } from './reviews.fetcher';
import { SupabaseClientFactory } from '../../common/factories/supabase-client.factory';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
type Route = (url: string, init?: RequestInit) => Response | undefined;
function mockFetch(...routes: Route[]) {
  const calls: string[] = [];
  global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    calls.push(url);
    for (const r of routes) {
      const res = r(url, init);
      if (res) return Promise.resolve(res);
    }
    return Promise.resolve(json({}, 404));
  }) as unknown as typeof fetch;
  return calls;
}
const H = { authorization: 'Bearer t' };

describe('reporting helpers', () => {
  it('metricOf: number, missing, and junk values', () => {
    const row = {
      metrics: [
        { metric: 'a', decimalValue: { value: '0.25' } },
        { metric: 'b', decimalValue: { value: 'abc' } },
      ],
    };
    expect(metricOf(row, 'a')).toBe(0.25);
    expect(metricOf(row, 'b')).toBeNull();
    expect(metricOf(row, 'zzz')).toBeNull();
    expect(metricOf({}, 'a')).toBeNull();
  });
  it('dimensionOf reads string or int64 values', () => {
    expect(
      dimensionOf(
        { dimensions: [{ dimension: 'v', int64Value: '10410' }] },
        'v',
      ),
    ).toBe('10410');
    expect(dimensionOf({}, 'v')).toBeNull();
  });
  it('shiftDays crosses month and year boundaries; dateKey pads', () => {
    expect(dateKey(shiftDays({ year: 2026, month: 1, day: 2 }, -3))).toBe(
      '2025-12-30',
    );
    expect(dateKey(shiftDays({ year: 2026, month: 3, day: 1 }, -1))).toBe(
      '2026-02-28',
    );
  });
});

describe('fetchIssues', () => {
  it('sorts by users, keeps only play.google.com links, tolerates junk numbers', async () => {
    mockFetch((u) =>
      u.includes('errorIssues:search')
        ? json({
            errorIssues: [
              {
                type: 'ANR',
                distinctUsers: '3',
                issueUri: 'https://evil.example/x',
              },
              {
                type: 'CRASH',
                distinctUsers: '9',
                errorReportCount: 'nope',
                issueUri: 'https://play.google.com/console/x',
              },
              { type: 'CRASH', issueUri: 'javascript:alert(1)' },
            ],
          })
        : undefined,
    );
    const rows = await fetchIssues(H);
    expect(rows.map((r) => r.users)).toEqual([9, 3, 0]);
    expect(rows[0].link).toBe('https://play.google.com/console/x');
    expect(rows[1].link).toBeNull();
    expect(rows[2].link).toBeNull();
    expect(rows[0].reports).toBe(0);
  });
  it('empty answer → empty list', async () => {
    mockFetch((u) => (u.includes('errorIssues:search') ? json({}) : undefined));
    expect(await fetchIssues(H)).toEqual([]);
  });
});

describe('fetchAnomalies', () => {
  it('maps the metric set name, value and start date', async () => {
    mockFetch((u) =>
      u.includes('/anomalies')
        ? json({
            anomalies: [
              {
                metricSet: 'apps/com.fenzit/crashRateMetricSet',
                metric: {
                  metric: 'crashRate',
                  decimalValue: { value: '0.07' },
                },
                timelineSpec: { startTime: { year: 2026, month: 11, day: 5 } },
              },
              { metric: { decimalValue: { value: 'NaN-ish' } } },
            ],
          })
        : undefined,
    );
    const rows = await fetchAnomalies(H);
    expect(rows[0]).toEqual({
      metricSet: 'crashRateMetricSet',
      metric: 'crashRate',
      value: 0.07,
      startDate: '2026-11-05',
    });
    expect(rows[1]).toEqual({
      metricSet: null,
      metric: null,
      value: null,
      startDate: null,
    });
  });
});

describe('fetchTracks', () => {
  const edit = {
    url: 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.fenzit/edits/e1',
    headers: H,
  } as never;
  it('drops junk version codes, defaults fields, joins review state', async () => {
    mockFetch(
      (u) =>
        u.endsWith('/edits/e1/tracks')
          ? json({
              tracks: [
                {
                  track: 'production',
                  releases: [
                    {
                      name: '1.4.10',
                      status: 'completed',
                      versionCodes: ['10410', '1e9', '', '-5'],
                    },
                  ],
                },
                { releases: [] },
              ],
            })
          : undefined,
      (u) =>
        u.endsWith('/tracks/production/releases')
          ? json({
              releases: [
                {
                  releaseLifecycleState: 'RELEASE_LIFECYCLE_STATE_PUBLISHED',
                  activeArtifacts: [{ versionCode: '10410' }],
                },
              ],
            })
          : undefined,
    );
    const rows = await fetchTracks(edit);
    expect(rows).toHaveLength(1); // the track without a name is skipped
    expect(rows[0].releases[0]).toMatchObject({
      versionCodes: [10410],
      userFraction: null,
      lifecycle: 'PUBLISHED',
      countryTargeting: null,
      inAppUpdatePriority: 0,
    });
  });
  it('a failing lifecycle read does not lose the tracks', async () => {
    mockFetch((u) =>
      u.endsWith('/edits/e1/tracks')
        ? json({
            tracks: [
              {
                track: 'beta',
                releases: [{ status: 'draft', versionCodes: ['1'] }],
              },
            ],
          })
        : undefined,
    );
    const rows = await fetchTracks(edit);
    expect(rows[0].releases[0].lifecycle).toBeNull();
  });
});

describe('fetchVitals', () => {
  const fresh = {
    freshnessInfo: {
      freshnesses: [
        {
          aggregationPeriod: 'DAILY',
          latestEndTime: { year: 2026, month: 11, day: 29 },
        },
      ],
    },
  };
  const day = (d: number, v: string, ver?: string) => ({
    startTime: { year: 2026, month: 11, day: d },
    dimensions: ver ? [{ dimension: 'versionCode', int64Value: ver }] : [],
    metrics: [
      { metric: 'userPerceivedCrashRate', decimalValue: { value: v } },
      { metric: 'distinctUsers', decimalValue: { value: '10' } },
    ],
  });
  it("keeps each version's newest day; a failing slow-render tile does not fail the call", async () => {
    mockFetch(
      (u) => (/MetricSet$/.test(u) ? json(fresh) : undefined),
      (u, init) => {
        if (!u.includes('crashRateMetricSet:query')) return undefined;
        const body = JSON.parse(String(init?.body)) as { dimensions: string[] };
        return json({
          rows: body.dimensions.length
            ? [day(20, '0.5', '1'), day(25, '0.1', '1'), day(22, '0.3', '2')]
            : [day(1, '0.01'), { metrics: [] }],
        });
      },
      (u) =>
        u.includes('anrRateMetricSet:query') ? json({ rows: [] }) : undefined,
      (u) =>
        u.includes('slowStartRateMetricSet:query')
          ? json({
              rows: [
                {
                  startTime: { year: 2026, month: 11, day: 1 },
                  metrics: [
                    {
                      metric: 'slowStartRate28dUserWeighted',
                      decimalValue: { value: '0.04' },
                    },
                  ],
                },
              ],
            })
          : undefined,
      (u) =>
        u.includes('slowRenderingRateMetricSet') ? json({}, 403) : undefined,
    );
    const v = await fetchVitals(H);
    expect(v.crash.daily).toHaveLength(1); // the dateless row is skipped
    expect(v.crash.byVersion).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ versionCode: '1', rate: 0.1 }),
        expect.objectContaining({ versionCode: '2', rate: 0.3 }),
      ]),
    );
    expect(v.crash.byVersion).toHaveLength(2);
    expect(v.slowStart).toBe(0.04);
    expect(v.slowRendering).toBeNull();
    expect(v.anr.daily).toEqual([]);
  });
  it('a failing crash read fails the whole call (stored as an error, last data kept)', async () => {
    mockFetch(() => json({}, 500));
    await expect(fetchVitals(H)).rejects.toThrow();
  });
});

describe('ReviewsFetcher.sync', () => {
  const review = (id: string, over: Record<string, unknown> = {}) => ({
    reviewId: id,
    authorName: 'A',
    comments: [
      {
        userComment: {
          text: 'nice',
          starRating: 5,
          lastModified: { seconds: '1764400000' },
          ...over,
        },
      },
    ],
  });
  function make() {
    const upsert = jest.fn().mockResolvedValue({ error: null });
    const factory = {
      createAdmin: () => ({ from: () => ({ upsert }) }),
    } as unknown as SupabaseClientFactory;
    return { fetcher: new ReviewsFetcher(factory), upsert };
  }
  it('upserts valid reviews, drops invalid ones, de-duplicates across pages', async () => {
    mockFetch((u) =>
      u.includes('/reviews?')
        ? u.includes('token=p2')
          ? json({ reviews: [review('a'), review('c')] })
          : json({
              reviews: [
                review('a'),
                review('b', { starRating: 0 }),
                review('', {}),
                review('d', { text: '' }),
              ],
              tokenPagination: { nextPageToken: 'p2' },
            })
        : undefined,
    );
    const { fetcher, upsert } = make();
    expect(await fetcher.sync(H)).toBe(2);
    const rows = upsert.mock.calls[0][0] as Array<{ review_id: string }>;
    expect(rows.map((r) => r.review_id).sort()).toEqual(['a', 'c']);
  });
  it('stars outside 1-5 are rejected (DB CHECK would fail the whole batch)', async () => {
    mockFetch((u) =>
      u.includes('/reviews?')
        ? json({ reviews: [review('x', { starRating: 6 })] })
        : undefined,
    );
    const { fetcher, upsert } = make();
    expect(await fetcher.sync(H)).toBe(0);
    expect(upsert).not.toHaveBeenCalled();
  });
  it('keeps the developer reply', async () => {
    mockFetch((u) =>
      u.includes('/reviews?')
        ? json({
            reviews: [
              {
                ...review('r'),
                comments: [
                  ...review('r').comments,
                  {
                    developerComment: {
                      text: 'thanks',
                      lastModified: { seconds: '1764400100' },
                    },
                  },
                ],
              },
            ],
          })
        : undefined,
    );
    const { fetcher, upsert } = make();
    await fetcher.sync(H);
    expect(
      (upsert.mock.calls[0][0] as Array<{ reply_text: string }>)[0].reply_text,
    ).toBe('thanks');
  });
  it('stops at 10 pages even if Google keeps sending a token', async () => {
    const calls = mockFetch((u) =>
      u.includes('/reviews?')
        ? json({ reviews: [], tokenPagination: { nextPageToken: 'more' } })
        : undefined,
    );
    await make().fetcher.sync(H);
    expect(calls).toHaveLength(10);
  });
  it('a DB failure is thrown so the kind is recorded as failed', async () => {
    mockFetch((u) =>
      u.includes('/reviews?') ? json({ reviews: [review('a')] }) : undefined,
    );
    const upsert = jest.fn().mockResolvedValue({ error: { message: 'x' } });
    const f = new ReviewsFetcher({
      createAdmin: () => ({ from: () => ({ upsert }) }),
    } as unknown as SupabaseClientFactory);
    await expect(f.sync(H)).rejects.toThrow('Saving reviews failed');
  });
});
