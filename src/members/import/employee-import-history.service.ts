import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { requireTenant } from '../../attendance/attendance-rpc.helpers';
import { ErrorCode } from '../../common/enums/error-code.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import { buildFailedRowsWorkbook } from './employee-import-failed-rows';
import {
  readImportHistory,
  type ImportHistoryPage,
} from './employee-import-history.read';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/** Import history and the failed-rows file (plan 7 P10, P11). Tenant-scoped everywhere. */
@Injectable()
export class EmployeeImportHistoryService {
  constructor(private readonly pg: PgPoolFactory) {}

  async list(
    user: RequestUser,
    cursor: string | null,
    limitRaw: string | undefined,
  ): Promise<ImportHistoryPage> {
    const tenantId = requireTenant(user);
    const limit = parseLimit(limitRaw);
    return this.pg.withTransaction((tx) =>
      readImportHistory(tx, tenantId, limit, cursor),
    );
  }

  async failedRowsFile(user: RequestUser, batchId: string): Promise<Buffer> {
    const tenantId = requireTenant(user);
    const file = await this.pg.withTransaction((tx) =>
      buildFailedRowsWorkbook(tx, tenantId, batchId),
    );
    if (!file) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'Not found',
      });
    }
    return file;
  }
}

/** 1–50, default 20. Anything else is a 422, never a silent clamp. */
export function parseLimit(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
    throw new UnprocessableEntityException({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: `limit must be a whole number from 1 to ${MAX_LIMIT}`,
    });
  }
  return n;
}
