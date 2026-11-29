import type { PoolClient } from 'pg';
import type { InviteSmsStatus } from '../../auth/invite-sms/invite-sms.service';
import type { ParsedRow } from './employee-import.parse';
import { loadSnapshot } from './employee-import.snapshot';
import { validateRowsDetailed } from './employee-import.validate';
import { phonesOf } from './employee-import.rows';
import { buildPlan, type PendingRow } from './employee-import-plan';

/** Thrown when the batch is no longer running (interrupted, or the process is stopping). */
export class RunStoppedError extends Error {
  constructor() {
    super('The import run is no longer running');
    this.name = 'RunStoppedError';
  }
}

export interface CreatedBatch {
  batchId: string;
  total: number;
  pending: number;
  skipped: number;
  pendingRows: PendingRow[];
}

export interface CreateBatchInput {
  tenantId: string;
  userId: string;
  fileName: string;
  inviteMode: 'now' | 'later';
  idempotencyKey: string;
  requestHash: string;
  rows: ParsedRow[];
  today: string;
}

/**
 * Checks the rows again against the company as it is now (a phone may have
 * joined since the review), then stores the batch and its rows. One
 * transaction: the batch exists only with all of its rows.
 */
export async function createBatchInTx(
  tx: PoolClient,
  input: CreateBatchInput,
): Promise<CreatedBatch> {
  const snapshot = await loadSnapshot(tx, input.tenantId, phonesOf(input.rows));
  const { output, cleaned } = validateRowsDetailed(
    input.rows,
    snapshot,
    input.today,
  );
  const plan = buildPlan(output, cleaned, snapshot);
  const total = plan.planned.length;
  const skipped = plan.planned.filter((r) => r.status === 'skipped').length;

  const batch = await tx.query<{ id: string }>(
    `insert into public.employee_import_batches
       (tenant_id, created_by, file_name, invite_mode, status, total_rows, skipped_count,
        idempotency_key, request_hash)
     values ($1, $2, $3, $4, 'running', $5, $6, $7, $8)
     returning id`,
    [
      input.tenantId,
      input.userId,
      input.fileName,
      input.inviteMode,
      total,
      skipped,
      input.idempotencyKey,
      input.requestHash,
    ],
  );
  const batchId = batch.rows[0].id;

  // Mode later: nothing is sent, so the row is "not sent" from the start.
  const smsAtStart = input.inviteMode === 'later' ? 'not_sent' : null;
  await tx.query(
    `insert into public.employee_import_rows
       (batch_id, tenant_id, row_number, status, employee_name, issue, sms_status)
     select $1, $2, t.rn, t.st, t.nm, t.iss, t.sms
       from unnest($3::int[], $4::text[], $5::text[], $6::text[], $7::text[])
         as t(rn, st, nm, iss, sms)`,
    [
      batchId,
      input.tenantId,
      plan.planned.map((r) => r.rowNumber),
      plan.planned.map((r) => r.status),
      plan.planned.map((r) => r.name),
      plan.planned.map((r) => r.issue),
      plan.planned.map((r) => (r.status === 'pending' ? smsAtStart : null)),
    ],
  );
  return {
    batchId,
    total,
    pending: total - skipped,
    skipped,
    pendingRows: plan.pending,
  };
}

/** Confirms the batch still runs and marks it active (the heartbeat). Stops the run otherwise. */
export async function touchRunning(
  tx: PoolClient,
  batchId: string,
): Promise<void> {
  const res = await tx.query(
    `update public.employee_import_batches set heartbeat_at = now()
      where id = $1 and status = 'running' returning id`,
    [batchId],
  );
  if (res.rowCount === 0) throw new RunStoppedError();
}

export async function markRowCreated(
  tx: PoolClient,
  a: {
    batchId: string;
    rowNumber: number;
    userId: string;
    wasReactivated: boolean;
    smsStatus: 'pending' | 'not_sent';
  },
): Promise<void> {
  const res = await tx.query(
    `update public.employee_import_rows
        set status = 'created', membership_user_id = $3, was_reactivated = $4, sms_status = $5
      where batch_id = $1 and row_number = $2 and status = 'pending'`,
    [a.batchId, a.rowNumber, a.userId, a.wasReactivated, a.smsStatus],
  );
  if (res.rowCount === 0) throw new RunStoppedError();
  await tx.query(
    `update public.employee_import_batches
        set created_count = created_count + 1, heartbeat_at = now()
      where id = $1`,
    [a.batchId],
  );
}

/** Own transaction: a failed row is counted and its issue stored, nothing else changes. */
export async function markRowFailed(
  tx: PoolClient,
  batchId: string,
  rowNumber: number,
  issue: string,
): Promise<void> {
  const batch = await tx.query(
    `update public.employee_import_batches
        set failed_count = failed_count + 1, heartbeat_at = now()
      where id = $1 and status = 'running' returning id`,
    [batchId],
  );
  if (batch.rowCount === 0) throw new RunStoppedError();
  const row = await tx.query(
    `update public.employee_import_rows set status = 'failed', issue = $3
      where batch_id = $1 and row_number = $2 and status = 'pending'`,
    [batchId, rowNumber, issue],
  );
  if (row.rowCount === 0) throw new RunStoppedError();
}

export async function setSmsStatus(
  tx: PoolClient,
  batchId: string,
  rowNumber: number,
  status: InviteSmsStatus,
): Promise<void> {
  await tx.query(
    `update public.employee_import_rows set sms_status = $3
      where batch_id = $1 and row_number = $2 and status = 'created'`,
    [batchId, rowNumber, status],
  );
  await tx.query(
    `update public.employee_import_batches set heartbeat_at = now() where id = $1`,
    [batchId],
  );
}

export interface BatchCounts {
  total_rows: number;
  created_count: number;
  failed_count: number;
  skipped_count: number;
}

/** Marks the run done. Null when the batch was already interrupted. */
export async function finishBatch(
  tx: PoolClient,
  batchId: string,
): Promise<BatchCounts | null> {
  const res = await tx.query<BatchCounts>(
    `update public.employee_import_batches
        set status = 'done', finished_at = now()
      where id = $1 and status = 'running'
      returning total_rows, created_count, failed_count, skipped_count`,
    [batchId],
  );
  return res.rows[0] ?? null;
}

/**
 * Marks a running batch interrupted. Its pending rows fail with the "upload
 * again" issue, and sms pending becomes not_sent (the result screen offers
 * Resend). With onlyIfStale, only a batch with no heartbeat for 2 minutes.
 */
export async function interruptBatch(
  tx: PoolClient,
  batchId: string,
  issue: string,
  onlyIfStale: boolean,
): Promise<boolean> {
  const batch = await tx.query(
    `update public.employee_import_batches
        set status = 'interrupted', finished_at = now()
      where id = $1 and status = 'running'
        and ($2::boolean = false or heartbeat_at < now() - interval '2 minutes')
      returning id`,
    [batchId, onlyIfStale],
  );
  if (batch.rowCount === 0) return false;
  const failed = await tx.query(
    `update public.employee_import_rows set status = 'failed', issue = $2
      where batch_id = $1 and status = 'pending' returning 1`,
    [batchId, issue],
  );
  await tx.query(
    `update public.employee_import_rows set sms_status = 'not_sent'
      where batch_id = $1 and sms_status = 'pending'`,
    [batchId],
  );
  await tx.query(
    `update public.employee_import_batches set failed_count = failed_count + $2
      where id = $1`,
    [batchId, failed.rowCount ?? 0],
  );
  return true;
}

export async function staleRunningBatchIds(tx: PoolClient): Promise<string[]> {
  const res = await tx.query<{ id: string }>(
    `select id::text as id from public.employee_import_batches
      where status = 'running' and heartbeat_at < now() - interval '2 minutes'`,
  );
  return res.rows.map((r) => r.id);
}

/** The batch a repeated idempotency key points at (a race lost to the first request). */
export async function batchByKey(
  tx: PoolClient,
  tenantId: string,
  key: string,
): Promise<{
  id: string;
  total_rows: number;
  skipped_count: number;
  request_hash: string;
} | null> {
  const res = await tx.query<{
    id: string;
    total_rows: number;
    skipped_count: number;
    request_hash: string;
  }>(
    `select id::text as id, total_rows, skipped_count, request_hash
       from public.employee_import_batches
      where tenant_id = $1 and idempotency_key = $2::uuid`,
    [tenantId, key],
  );
  return res.rows[0] ?? null;
}
