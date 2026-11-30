import { envelopeOf } from './snapshot-view';
import { SnapshotRow } from './sync/snapshot.repo';

const row = (over: Partial<SnapshotRow> = {}): SnapshotRow => ({
  kind: 'tracks',
  payload: { a: 1 },
  fetched_at: new Date().toISOString(),
  last_error: null,
  last_error_at: null,
  ...over,
});
const hoursAgo = (h: number) =>
  new Date(Date.now() - h * 3_600_000).toISOString();

describe('envelopeOf', () => {
  it('not configured → no data, error not_configured', () => {
    expect(envelopeOf([row()], 'tracks', false)).toMatchObject({
      data: null,
      error: 'not_configured',
      stale: false,
    });
  });
  it('never synced → empty, not an error', () => {
    expect(envelopeOf([], 'tracks', true)).toEqual({
      data: null,
      fetchedAt: null,
      stale: false,
      error: null,
    });
  });
  it('fresh row is not stale', () => {
    expect(envelopeOf([row()], 'tracks', true)).toMatchObject({
      stale: false,
      error: null,
    });
  });
  it('29h old is fresh, 31h old is stale (one missed night)', () => {
    expect(
      envelopeOf([row({ fetched_at: hoursAgo(29) })], 'tracks', true).stale,
    ).toBe(false);
    expect(
      envelopeOf([row({ fetched_at: hoursAgo(31) })], 'tracks', true).stale,
    ).toBe(true);
  });
  it('failed sync keeps the last good data, marked stale with the reason', () => {
    const e = envelopeOf([row({ last_error: 'permission' })], 'tracks', true);
    expect(e).toMatchObject({
      data: { a: 1 },
      stale: true,
      error: 'permission',
    });
  });
  it('first sync failed (null payload): no data, no fetchedAt, error shown, not stale', () => {
    const e = envelopeOf(
      [row({ payload: null, last_error: 'unavailable' })],
      'tracks',
      true,
    );
    expect(e).toMatchObject({
      data: null,
      fetchedAt: null,
      stale: false,
      error: 'unavailable',
    });
  });
  it('falsy-but-real payloads (empty list, 0) still count as data', () => {
    expect(envelopeOf([row({ payload: [] })], 'tracks', true).data).toEqual([]);
    expect(envelopeOf([row({ payload: 0 })], 'tracks', true).data).toBe(0);
  });
  it('picks only its own kind', () => {
    expect(
      envelopeOf([row({ kind: 'listing' })], 'tracks', true).data,
    ).toBeNull();
  });
});
