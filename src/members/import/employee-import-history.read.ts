import type { PoolClient } from 'pg';

export interface ImportHistoryItem {
  batchId: string;
  fileName: string;
  createdByName: string;
  createdAt: string;
  status: string;
  total: number;
  created: number;
  failed: number;
  skipped: number;
  undoneAt: string | null;
  undoneByName: string | null;
}

export interface ImportHistoryPage {
  items: ImportHistoryItem[];
  nextCursor: string | null;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Opaque cursor: created_at and id of the last row on the page (P11). The time
 * is Postgres's own text (microseconds); a JS Date would cut it to
 * milliseconds and skip batches made in the same millisecond.
 */
export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify([createdAt, id])).toString('base64url');
}

function decodeCursor(cursor: string): { at: string; id: string } | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as unknown;
    if (
      Array.isArray(parsed) &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      !Number.isNaN(Date.parse(parsed[0])) &&
      UUID_RE.test(parsed[1])
    ) {
      return { at: parsed[0], id: parsed[1] };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Newest first, keyset on (created_at, id), tenant-scoped (P11). A malformed
 * cursor reads as no cursor: the first page.
 */
export async function readImportHistory(
  tx: PoolClient,
  tenantId: string,
  limit: number,
  cursor: string | null,
): Promise<ImportHistoryPage> {
  const c = cursor ? decodeCursor(cursor) : null;
  const res = await tx.query<{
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
  }>(
    `select b.id::text as id, b.file_name, u.name as created_by_name, b.created_at,
            b.created_at::text as cursor_at,
            b.status, b.total_rows, b.created_count, b.failed_count, b.skipped_count,
            b.undone_at, uu.name as undone_by_name
       from public.employee_import_batches b
       left join public.users u on u.id = b.created_by
       left join public.users uu on uu.id = b.undone_by
      where b.tenant_id = $1
        and ($2::timestamptz is null or (b.created_at, b.id) < ($2::timestamptz, $3::uuid))
      order by b.created_at desc, b.id desc
      limit $4`,
    [tenantId, c?.at ?? null, c?.id ?? null, limit + 1],
  );
  const hasMore = res.rows.length > limit;
  const rows = res.rows.slice(0, limit);
  const last = rows[rows.length - 1];
  return {
    items: rows.map((r) => ({
      batchId: r.id,
      fileName: r.file_name,
      createdByName: r.created_by_name ?? '',
      createdAt: r.created_at.toISOString(),
      status: r.status,
      total: r.total_rows,
      created: r.created_count,
      failed: r.failed_count,
      skipped: r.skipped_count,
      undoneAt: r.undone_at ? r.undone_at.toISOString() : null,
      undoneByName: r.undone_by_name ?? null,
    })),
    nextCursor: hasMore && last ? encodeCursor(last.cursor_at, last.id) : null,
  };
}
