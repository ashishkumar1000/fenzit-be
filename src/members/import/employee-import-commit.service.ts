import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { requireTenant } from '../../attendance/attendance-rpc.helpers';
import { EnrolmentsService } from '../../attendance/enrolments.service';
import { InviteSmsService } from '../../auth/invite-sms/invite-sms.service';
import { ErrorCode } from '../../common/enums/error-code.enum';
import { canonicalJson } from '../../common/interceptors/idempotency.interceptor';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import { istTodayIso } from '../../reports/registry/report-params.util';
import { dtoToParsedRows } from './employee-import.rows';
import {
  batchByKey,
  createBatchInTx,
  interruptBatch,
  staleRunningBatchIds,
  type CreatedBatch,
} from './employee-import-batch.store';
import { EmployeeImportRunner, type RunInput } from './employee-import-runner';
import { INTERRUPTED_ISSUE } from './employee-import-errors';
import type { CommitImportDto } from './dto/commit-import.dto';
import {
  readBatchStatus,
  type EmployeeImportStatus,
} from './employee-import-status.read';

/** Shortcut: in-process background run; move to a queue if imports grow beyond a few hundred rows or multiple instances run. */
@Injectable()
export class EmployeeImportCommitService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger('EmployeeImport');
  private readonly runner: EmployeeImportRunner;
  private readonly runs = new Set<Promise<void>>();
  private sweeper: NodeJS.Timeout | null = null;

  constructor(
    private readonly pg: PgPoolFactory,
    enrolments: EnrolmentsService,
    sms: InviteSmsService,
  ) {
    this.runner = new EmployeeImportRunner(pg, enrolments, sms);
  }

  /**
   * Starts an import: the rows are checked again, the batch is stored, and the
   * run starts after the response. Returns the counts at start (the client
   * polls the status for progress).
   */
  async start(
    user: RequestUser,
    dto: CommitImportDto,
    idempotencyKey: string,
    clientChannel?: string,
  ): Promise<{
    batchId: string;
    total: number;
    pending: number;
    skipped: number;
  }> {
    const tenantId = requireTenant(user);
    const parsed = dtoToParsedRows(dto.rows);
    // One "today" for the re-check and the run, so IST midnight cannot split them.
    const today = istTodayIso();
    const req: CommitRequest = {
      key: idempotencyKey,
      hash: hashCommit(dto),
      today,
    };
    const created = await this.pg
      .withTransaction((tx) =>
        this.createOrReplay(tx, user, tenantId, dto, req, parsed),
      )
      .catch((err: unknown) => this.rethrowRace(err, tenantId, req));
    if (created === null) throw this.inProgress();
    const { batch } = created;
    if (created.replayed) {
      return {
        batchId: batch.batchId,
        total: batch.total,
        pending: batch.pending,
        skipped: batch.skipped,
      };
    }
    this.launch({
      batchId: batch.batchId,
      caller: user,
      tenantId,
      inviteMode: dto.inviteMode,
      rows: batch.pendingRows,
      today,
      // Held in memory for the run: the request is gone by the time a row
      // sends, and a replay (idempotency) never launches a run.
      clientChannel,
    });
    return {
      batchId: batch.batchId,
      total: batch.total,
      pending: batch.pending,
      skipped: batch.skipped,
    };
  }

  /** Tenant-scoped read of one batch. Another company's id is a 404. */
  async status(
    user: RequestUser,
    batchId: string,
  ): Promise<EmployeeImportStatus> {
    const tenantId = requireTenant(user);
    const out = await this.pg.withTransaction((tx) =>
      readBatchStatus(tx, tenantId, batchId),
    );
    if (!out) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'Not found',
      });
    }
    return out;
  }

  /** Boot-style sweep: running batches with no heartbeat for 2 minutes are interrupted. */
  async sweepStale(): Promise<number> {
    return this.pg.withTransaction(async (tx) => {
      const ids = await staleRunningBatchIds(tx);
      let swept = 0;
      for (const id of ids) {
        if (await interruptBatch(tx, id, INTERRUPTED_ISSUE, true)) swept += 1;
      }
      return swept;
    });
  }

  /** Sweeps at boot and every minute, so a crashed run is marked interrupted. */
  onModuleInit(): void {
    const sweep = () =>
      this.sweepStale().catch((err: unknown) =>
        this.logger.error(`Import sweep failed: ${(err as Error).name}`),
      );
    void sweep();
    this.sweeper = setInterval(() => void sweep(), 60_000);
    this.sweeper.unref();
  }

  /**
   * Stops every run at its next row, then waits for them to settle. Must be
   * onModuleDestroy: Nest destroys modules in reverse import depth, so this
   * runs before PgModule ends the pool and the interrupt write still lands.
   */
  async onModuleDestroy(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    this.runner.stop();
    await Promise.allSettled([...this.runs]);
  }

  private launch(input: RunInput): void {
    const run = Promise.resolve().then(() => this.runner.run(input));
    this.runs.add(run);
    void run.finally(() => this.runs.delete(run));
  }

  /**
   * Same key → the batch it made (replay). Otherwise store the new batch. The
   * key is read after the tenant lock, so a retry that waited on the first
   * request's lock replays its batch instead of seeing it running (409).
   */
  private async createOrReplay(
    tx: Parameters<Parameters<PgPoolFactory['withTransaction']>[0]>[0],
    user: RequestUser,
    tenantId: string,
    dto: CommitImportDto,
    req: CommitRequest,
    parsed: ReturnType<typeof dtoToParsedRows>,
  ): Promise<{ batch: CreatedBatch; replayed: boolean } | null> {
    await tx.query('select public.attendance_lock_tenant($1, true)', [
      tenantId,
    ]);
    const prior = await batchByKey(tx, tenantId, req.key);
    if (prior) return { batch: replayBatch(prior, req.hash), replayed: true };
    const running = await tx.query(
      `select 1 from public.employee_import_batches where tenant_id = $1 and status = 'running'`,
      [tenantId],
    );
    if (running.rowCount !== 0) return null;
    const batch = await createBatchInTx(tx, {
      tenantId,
      userId: user.userId,
      fileName: dto.fileName,
      inviteMode: dto.inviteMode,
      idempotencyKey: req.key,
      requestHash: req.hash,
      rows: parsed,
      today: req.today,
    });
    return { batch, replayed: false };
  }

  /**
   * A unique violation means a parallel request won the race. The key clash
   * answers with the winner's batch (replay); the one-running index answers 409.
   */
  private async rethrowRace(
    err: unknown,
    tenantId: string,
    req: CommitRequest,
  ): Promise<{ batch: CreatedBatch; replayed: boolean }> {
    const e = err as { code?: string; constraint?: string };
    if (e.code !== '23505') throw err;
    if (e.constraint === 'employee_import_batches_one_running_idx')
      throw this.inProgress();
    if (e.constraint === 'employee_import_batches_idempotency_key') {
      const prior = await this.pg.withTransaction((tx) =>
        batchByKey(tx, tenantId, req.key),
      );
      if (prior) return { batch: replayBatch(prior, req.hash), replayed: true };
    }
    throw err;
  }

  private inProgress(): ConflictException {
    return new ConflictException({
      error_code: ErrorCode.IMPORT_ALREADY_RUNNING,
      message:
        'Another employee import is already running. Please wait until it finishes.',
    });
  }
}

interface CommitRequest {
  key: string;
  hash: string;
  today: string;
}

/** Fingerprint of what was sent: same key + same rows, mode and file = same batch. */
function hashCommit(dto: CommitImportDto): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        rows: dto.rows,
        inviteMode: dto.inviteMode,
        fileName: dto.fileName,
      }),
    )
    .digest('hex');
}

/** The batch a key made. The same key with different data is a client bug (422), never a replay. */
function replayBatch(
  prior: {
    id: string;
    total_rows: number;
    skipped_count: number;
    request_hash: string;
  },
  hash: string,
): CreatedBatch {
  if (prior.request_hash !== hash) {
    throw new UnprocessableEntityException({
      error_code: ErrorCode.IDEMPOTENCY_KEY_REUSED,
      message:
        'This request was already used for another import. Please confirm again.',
    });
  }
  return {
    batchId: prior.id,
    total: prior.total_rows,
    pending: prior.total_rows - prior.skipped_count,
    skipped: prior.skipped_count,
    pendingRows: [],
  };
}
