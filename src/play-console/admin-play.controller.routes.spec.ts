import { AdminPlayController } from './admin-play.controller';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { SYNC_KINDS } from './sync/play-sync.service';
import type { SnapshotRow } from './sync/snapshot.repo';

const user: RequestUser = {
  userId: 'admin-1',
  tenantId: null,
  role: null,
  platformAdmin: true,
  rawJwt: 'jwt',
};

const fetchedAt = new Date().toISOString();
const rows: SnapshotRow[] = [
  {
    kind: 'tracks',
    payload: [{ track: 'production' }],
    fetched_at: fetchedAt,
    last_error: null,
    last_error_at: null,
  },
  {
    kind: 'listing',
    payload: { defaultLanguage: 'en-IN' },
    fetched_at: fetchedAt,
    last_error: 'unavailable',
    last_error_at: fetchedAt,
  },
];

describe('AdminPlayController routes', () => {
  let snapshots: { readAll: jest.Mock };
  let auth: { isConfigured: jest.Mock };
  let reviews: { list: jest.Mock; reply: jest.Mock };
  let rollout: { update: jest.Mock };
  let sync: { refresh: jest.Mock };
  let controller: AdminPlayController;

  beforeEach(() => {
    snapshots = { readAll: jest.fn().mockResolvedValue(rows) };
    auth = { isConfigured: jest.fn().mockReturnValue(true) };
    reviews = {
      list: jest.fn().mockResolvedValue({
        items: [],
        nextCursor: null,
        summary: { count: 0, avgStars: null, unreplied: 0, byStar: [] },
      }),
      reply: jest.fn().mockResolvedValue({ replyText: 'Thanks' }),
    };
    rollout = { update: jest.fn().mockResolvedValue({ changed: true }) };
    sync = { refresh: jest.fn().mockReturnValue({ started: [], skipped: [] }) };
    controller = new AdminPlayController(
      snapshots as never,
      auth as never,
      reviews as never,
      rollout as never,
      sync as never,
    );
  });

  it('wraps the synced snapshots in envelopes for the overview', async () => {
    const result = await controller.overview();

    expect(result.tracks).toMatchObject({
      data: [{ track: 'production' }],
      fetchedAt,
      stale: false,
      error: null,
    });
    expect(result.listing).toMatchObject({
      data: { defaultLanguage: 'en-IN' },
      stale: true,
      error: 'unavailable',
    });
    expect(result.anomalies).toEqual({
      data: null,
      fetchedAt: null,
      stale: false,
      error: null,
    });
  });

  it('reports not_configured envelopes when Play credentials are absent', async () => {
    auth.isConfigured.mockReturnValue(false);
    snapshots.readAll.mockResolvedValue([]);

    const result = await controller.overview();

    expect(result.tracks.error).toBe('not_configured');
    expect(result.listing.error).toBe('not_configured');
    expect(result.anomalies.error).toBe('not_configured');
  });

  it('returns vitals and issues envelopes with the bad-behaviour thresholds', async () => {
    const result = await controller.vitals();

    expect(result.vitals).toMatchObject({ data: null, error: null });
    expect(result.issues).toMatchObject({ data: null, error: null });
    expect(result.thresholds).toEqual({ crash: 0.0109, anr: 0.0047 });
  });

  it('returns the review page with a sync envelope and forwards the query', async () => {
    const query = { limit: 10, replied: false };
    const page = {
      items: [{ review_id: 'r1' }],
      nextCursor: 'cursor-1',
      summary: { count: 1, avgStars: 5, unreplied: 1, byStar: [0, 0, 0, 0, 1] },
    };
    reviews.list.mockResolvedValue(page);
    const withReviews = [
      ...rows,
      {
        kind: 'reviews' as const,
        payload: { synced: 1 },
        fetched_at: fetchedAt,
        last_error: null,
        last_error_at: null,
      },
    ];
    snapshots.readAll.mockResolvedValue(withReviews);

    const result = await controller.listReviews(query);

    expect(result).toMatchObject(page);
    expect(result.sync).toMatchObject({
      data: { synced: 1 },
      error: null,
    });
    expect(reviews.list).toHaveBeenCalledWith(query);
  });

  it('delegates a review reply and a production rollout to their services', async () => {
    const dto = {
      action: 'set_fraction' as const,
      userFraction: 0.5,
      expectedVersionCode: 10410,
    };

    await expect(
      controller.reply(user, 'review-1', { replyText: 'Thanks' }),
    ).resolves.toEqual({ replyText: 'Thanks' });
    expect(reviews.reply).toHaveBeenCalledWith('admin-1', 'review-1', 'Thanks');

    await expect(controller.updateRollout(user, dto)).resolves.toEqual({
      changed: true,
    });
    expect(rollout.update).toHaveBeenCalledWith('admin-1', dto);
  });

  it('refreshes the requested kinds, or every kind when omitted', async () => {
    await controller.refresh({ kinds: ['reviews', 'listing'] });
    await controller.refresh({});

    expect(sync.refresh).toHaveBeenNthCalledWith(1, ['reviews', 'listing']);
    expect(sync.refresh).toHaveBeenNthCalledWith(2, SYNC_KINDS);
  });
});
