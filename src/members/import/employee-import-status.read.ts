import type { PoolClient } from 'pg';

export interface EmployeeImportStatusRow {
  rowNumber: number;
  name: string | null;
  status: string;
  issue: string | null;
  smsStatus: string | null;
}

export interface EmployeeImportStatus {
  batchId: string;
  status: string;
  fileName: string;
  inviteMode: string;
  total: number;
  created: number;
  failed: number;
  skipped: number;
  finishedAt: string | null;
  rows: EmployeeImportStatusRow[];
}

/**
 * One batch with its per-row outcomes. Tenant-scoped in the query: another
 * company's batch id reads as "no batch" (null → 404).
 */
export async function readBatchStatus(
  tx: PoolClient,
  tenantId: string,
  batchId: string,
): Promise<EmployeeImportStatus | null> {
  const batch = await tx.query<{
    id: string;
    status: string;
    file_name: string;
    invite_mode: string;
    total_rows: number;
    created_count: number;
    failed_count: number;
    skipped_count: number;
    finished_at: Date | null;
  }>(
    `select id::text as id, status, file_name, invite_mode, total_rows,
            created_count, failed_count, skipped_count, finished_at
       from public.employee_import_batches
      where id = $1::uuid and tenant_id = $2::uuid`,
    [batchId, tenantId],
  );
  const b = batch.rows[0];
  if (!b) return null;
  const rows = await tx.query<{
    row_number: number;
    employee_name: string | null;
    status: string;
    issue: string | null;
    sms_status: string | null;
  }>(
    `select row_number, employee_name, status, issue, sms_status
       from public.employee_import_rows
      where batch_id = $1::uuid and tenant_id = $2::uuid
      order by row_number`,
    [batchId, tenantId],
  );
  return {
    batchId: b.id,
    status: b.status,
    fileName: b.file_name,
    inviteMode: b.invite_mode,
    total: b.total_rows,
    created: b.created_count,
    failed: b.failed_count,
    skipped: b.skipped_count,
    finishedAt: b.finished_at ? b.finished_at.toISOString() : null,
    rows: rows.rows.map((r) => ({
      rowNumber: r.row_number,
      name: r.employee_name,
      status: r.status,
      issue: r.issue,
      smsStatus: r.sms_status,
    })),
  };
}
