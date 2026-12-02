import { Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { InviteSmsService } from '../../auth/invite-sms/invite-sms.service';
import { EnrolmentsService } from '../../attendance/enrolments.service';
import { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import { importOrder, type PendingRow } from './employee-import-plan';
import {
  errorTag,
  INTERRUPTED_ISSUE,
  MANAGER_NOT_IMPORTED,
  plainIssue,
} from './employee-import-errors';
import {
  finishBatch,
  interruptBatch,
  markRowCreated,
  markRowFailed,
  RunStoppedError,
  setSmsStatus,
  touchRunning,
} from './employee-import-batch.store';
import { writeImportRowInTx } from './employee-import-row-write';
import { insertImportSummary } from './employee-import-audit';

/** Everything one background run needs. The caller starts it after the 202 is sent. */
export interface RunInput {
  batchId: string;
  caller: RequestUser;
  tenantId: string;
  inviteMode: 'now' | 'later';
  rows: PendingRow[];
  today: string;
  /** `X-Client-Channel` captured at commit; a dev client's rows are skipped. */
  clientChannel?: string;
}

/**
 * The background run (plan 6, scope 3): one pg transaction per row, in
 * manager-first order. A row's failure is its own; a stopped batch stops the
 * loop. Never throws: any unexpected error is logged (no row values) and the
 * batch is marked interrupted, so an unhandled rejection cannot crash Node.
 */
export class EmployeeImportRunner {
  private readonly logger = new Logger('EmployeeImport');
  /** Stops the loop at the next row (process shutdown). */
  private stopping = false;

  constructor(
    private readonly pg: PgPoolFactory,
    private readonly enrolments: EnrolmentsService,
    private readonly sms: InviteSmsService,
  ) {}

  stop(): void {
    this.stopping = true;
  }

  async run(input: RunInput): Promise<void> {
    try {
      await this.runRows(input);
    } catch (err) {
      if (!(err instanceof RunStoppedError)) {
        this.logger.error(`Import run failed: ${errorTag(err)}`);
      }
      await this.pg
        .withTransaction((tx) => interrupt(tx, input.batchId))
        .catch((e: unknown) =>
          this.logger.error(
            `Could not mark the import interrupted: ${errorTag(e)}`,
          ),
        );
    }
  }

  private async runRows(input: RunInput): Promise<void> {
    const created = new Map<number, string>();
    for (const row of importOrder(input.rows)) {
      if (this.stopping) throw new RunStoppedError();
      const managerUserId = resolveManager(row, created);
      if (managerUserId === undefined) {
        await this.pg.withTransaction((tx) =>
          markRowFailed(tx, input.batchId, row.rowNumber, MANAGER_NOT_IMPORTED),
        );
        continue;
      }
      await this.importOne(input, row, managerUserId, created);
    }
    await this.finish(input);
  }

  private async importOne(
    input: RunInput,
    row: PendingRow,
    managerUserId: string | null,
    created: Map<number, string>,
  ): Promise<void> {
    let outcome: { userId: string; wasReactivated: boolean } | null = null;
    try {
      outcome = await this.pg.withTransaction(async (tx) => {
        await touchRunning(tx, input.batchId);
        const wrote = await writeImportRowInTx(tx, this.enrolments, {
          caller: input.caller,
          tenantId: input.tenantId,
          row: row.clean,
          managerUserId,
          today: input.today,
        });
        await markRowCreated(tx, {
          batchId: input.batchId,
          rowNumber: row.rowNumber,
          userId: wrote.userId,
          wasReactivated: wrote.wasReactivated,
          smsStatus: input.inviteMode === 'now' ? 'pending' : 'not_sent',
        });
        return wrote;
      });
    } catch (err) {
      if (err instanceof RunStoppedError) throw err;
      this.logger.warn(`Import row not created: ${errorTag(err)}`);
      await this.pg.withTransaction((tx) =>
        markRowFailed(tx, input.batchId, row.rowNumber, plainIssue(err)),
      );
      return;
    }
    created.set(row.rowNumber, outcome.userId);
    if (input.inviteMode === 'now') {
      await this.sendSms(input, row, outcome.userId);
    }
  }

  /** After the commit: an SMS problem is a status, never a failed row. */
  private async sendSms(
    input: RunInput,
    row: PendingRow,
    userId: string,
  ): Promise<void> {
    const status = await this.sms
      .sendInviteSms({
        tenantId: input.tenantId,
        membershipUserId: userId,
        countryCode: '+91',
        phoneNumber: row.clean.mobile ?? '',
        name: row.clean.fullName,
        clientChannel: input.clientChannel,
      })
      .catch(() => 'failed' as const);
    // A failed status save only loses the label; the row and the run go on.
    await this.pg
      .withTransaction((tx) =>
        setSmsStatus(tx, input.batchId, row.rowNumber, status),
      )
      .catch((err: unknown) =>
        this.logger.warn(`Import SMS status not saved: ${errorTag(err)}`),
      );
  }

  /** Done first, in its own commit: an audit failure must not turn a finished run into interrupted. */
  private async finish(input: RunInput): Promise<void> {
    const counts = await this.pg.withTransaction((tx) =>
      finishBatch(tx, input.batchId),
    );
    if (counts === null) throw new RunStoppedError();
    const wrote = await this.pg
      .withTransaction((tx) =>
        insertImportSummary(tx, {
          userId: input.caller.userId,
          tenantId: input.tenantId,
          batchId: input.batchId,
          counts,
        }),
      )
      .catch((err: unknown) => {
        this.logger.error(`Import summary audit failed: ${errorTag(err)}`);
        return true;
      });
    if (!wrote)
      this.logger.warn(
        'Import summary audit skipped: the admin is no longer active',
      );
  }
}

/**
 * Manager user id for a row: undefined when a same-file manager did not
 * import (the row fails), null for "no manager" (the company default applies),
 * else the id. Same-file managers are created first by importOrder.
 */
function resolveManager(
  row: PendingRow,
  created: Map<number, string>,
): string | null | undefined {
  if (row.parentRowNumber !== null) {
    return created.get(row.parentRowNumber) ?? undefined;
  }
  return row.existingManagerUserId;
}

async function interrupt(tx: PoolClient, batchId: string): Promise<void> {
  await interruptBatch(tx, batchId, INTERRUPTED_ISSUE, false);
}
