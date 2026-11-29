import { Injectable, Logger } from '@nestjs/common';
import { requireTenant } from '../../attendance/attendance-rpc.helpers';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import { removeInTx } from '../member-remove';
import { insertBatchAudit } from './employee-import-audit';
import { markBatchUndone, planUndo } from './employee-import-undo.store';

/**
 * Undo an import (plan 7). One transaction under the tenant lock: the batch and
 * its memberships are locked, blockers are checked, then each invited member is
 * removed with the same helper as DELETE /members/:id. All or nothing.
 */
@Injectable()
export class EmployeeImportUndoService {
  private readonly logger = new Logger('EmployeeImport');

  constructor(private readonly pg: PgPoolFactory) {}

  async undo(
    user: RequestUser,
    batchId: string,
  ): Promise<{ batchId: string; removed: number }> {
    const tenantId = requireTenant(user);
    return this.pg.withTransaction(async (tx) => {
      await tx.query('select public.attendance_lock_tenant($1, true)', [
        tenantId,
      ]);
      const plan = await planUndo(tx, tenantId, batchId);
      for (const target of plan.toRemove) {
        await removeInTx(tx, {
          actorUserId: user.userId,
          tenantId,
          memberUserId: target.userId,
          caller: user,
          logger: this.logger,
          via: 'import_undo',
          skipApprovalDiff: !target.hasReports,
        });
      }
      await markBatchUndone(tx, batchId, user.userId);
      await insertBatchAudit(tx, {
        userId: user.userId,
        tenantId,
        action: 'member.import_undo',
        details: { batch_id: batchId, removed_count: plan.toRemove.length },
      });
      return { batchId, removed: plan.toRemove.length };
    });
  }
}
