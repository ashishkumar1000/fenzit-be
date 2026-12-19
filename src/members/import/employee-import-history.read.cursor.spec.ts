import type { PoolClient } from 'pg';
import {
  encodeCursor,
  readImportHistory,
} from './employee-import-history.read';

const TENANT = 'tenant-A';
const UUID = '11111111-1111-4111-8111-111111111111';
const CREATED_AT = new Date('2026-12-01T10:00:00.000Z');

interface Row {
  id: string;
  file_name: string;
  created_by_name: string | null;
  created_at: Date;
  cursor_at: string;
  status: string;
  total_rows: number;
  created_count: number;
  failed_count: number;
  skipped_count: number;
  undone_at: Date | null;
  undone_by_name: string | null;
}

const historyRow = (over: Partial<Row> = {}): Row => ({
  id: UUID,
  file_name: 'team.xlsx',
  created_by_name: 'Owner',
  created_at: CREATED_AT,
  cursor_at: '2026-12-01 10:00:00.123456+00',
  status: 'done',
  total_rows: 5,
  created_count: 3,
  failed_count: 1,
  skipped_count: 1,
  undone_at: null,
  undone_by_name: null,
  ...over,
});

function fakeTx(rows: Row[]) {
  const params: unknown[][] = [];
  const query = jest.fn((_sql: string, args: unknown[] = []) => {
    params.push(args);
    return { rows, rowCount: rows.length };
  });
  return { tx: { query } as unknown as PoolClient, params };
}

describe('readImportHistory — keyset cursor', () => {
  it('decodes and maps the first page, with null names and dates normalised', async () => {
    const { tx, params } = fakeTx([
      historyRow({ created_by_name: null, undone_at: null }),
    ]);

    const page = await readImportHistory(tx, TENANT, 20, null);

    expect(params).toEqual([[TENANT, null, null, 21]]);
    expect(page).toEqual({
      items: [
        {
          batchId: UUID,
          fileName: 'team.xlsx',
          createdByName: '',
          createdAt: '2026-12-01T10:00:00.000Z',
          status: 'done',
          total: 5,
          created: 3,
          failed: 1,
          skipped: 1,
          undoneAt: null,
          undoneByName: null,
        },
      ],
      nextCursor: null,
    });
  });

  it('maps an undone batch and its actor name', async () => {
    const { tx } = fakeTx([
      historyRow({
        status: 'undone',
        undone_at: new Date('2026-12-02T08:30:00.000Z'),
        undone_by_name: 'Owner',
      }),
    ]);

    const page = await readImportHistory(tx, TENANT, 20, null);

    expect(page.items[0]).toMatchObject({
      status: 'undone',
      undoneAt: '2026-12-02T08:30:00.000Z',
      undoneByName: 'Owner',
    });
  });

  it('returns a next cursor only when more than one page exists, using the last row kept', async () => {
    const rows = [
      historyRow({ id: 'id-1', cursor_at: '2026-12-03 10:00:00+00' }),
      historyRow({ id: 'id-2', cursor_at: '2026-12-02 10:00:00+00' }),
      historyRow({ id: 'id-3', cursor_at: '2026-12-01 10:00:00+00' }),
    ];
    const { tx, params } = fakeTx(rows);

    const page = await readImportHistory(tx, TENANT, 2, null);

    expect(params).toEqual([[TENANT, null, null, 3]]);
    expect(page.items).toHaveLength(2);
    expect(page.items.map((i) => i.batchId)).toEqual(['id-1', 'id-2']);
    expect(page.nextCursor).not.toBeNull();
    const decoded = JSON.parse(
      Buffer.from(page.nextCursor as string, 'base64url').toString('utf8'),
    );
    expect(decoded).toEqual(['2026-12-02 10:00:00+00', 'id-2']);
  });

  it('sends the decoded timestamp and id as the keyset boundary for the next page', async () => {
    const { tx, params } = fakeTx([historyRow()]);
    const cursor = encodeCursor('2026-12-02 10:00:00.123456+00', UUID);

    const page = await readImportHistory(tx, TENANT, 10, cursor);

    expect(params).toEqual([
      [TENANT, '2026-12-02 10:00:00.123456+00', UUID, 11],
    ]);
    expect(page.nextCursor).toBeNull();
  });

  it.each([
    ['not base64url JSON', '!!!not-a-cursor'],
    [
      'JSON that is not an array',
      Buffer.from('{"at":1}').toString('base64url'),
    ],
    [
      'an array with a non-string date',
      Buffer.from(JSON.stringify([123, UUID])).toString('base64url'),
    ],
    [
      'an array with a non-date timestamp',
      Buffer.from(JSON.stringify(['not-a-date', UUID])).toString('base64url'),
    ],
    [
      'an array with a non-uuid id',
      Buffer.from(
        JSON.stringify(['2026-12-02T10:00:00Z', 'not-a-uuid']),
      ).toString('base64url'),
    ],
  ])(
    'treats a malformed cursor (%s) as the first page',
    async (_label, cursor) => {
      const { tx, params } = fakeTx([]);

      const page = await readImportHistory(tx, TENANT, 5, cursor);

      expect(params).toEqual([[TENANT, null, null, 6]]);
      expect(page).toEqual({ items: [], nextCursor: null });
    },
  );

  it('answers an empty page for a company with no imports', async () => {
    const { tx } = fakeTx([]);

    await expect(readImportHistory(tx, TENANT, 20, null)).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
  });
});
