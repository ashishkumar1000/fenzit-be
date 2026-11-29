import { Injectable } from '@nestjs/common';
import { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import { requireTenant } from '../../attendance/attendance-rpc.helpers';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import { EmployeeImportCheckService } from './employee-import.check.service';
import {
  buildErrorRowsWorkbook,
  errorRowsValues,
} from './employee-import-error-rows';
import { readLists } from './employee-import.service';
import type { ImportRowDto } from './dto/validate-import.dto';

/** Error-rows file (plan 7 P8/P9): re-validates the rows on the server, then writes the error ones. */
@Injectable()
export class EmployeeImportErrorsService {
  constructor(
    private readonly pg: PgPoolFactory,
    private readonly checks: EmployeeImportCheckService,
  ) {}

  async errorRowsFile(
    user: RequestUser,
    rows: ImportRowDto[],
  ): Promise<Buffer> {
    const tenantId = requireTenant(user);
    const { output } = await this.checks.errorRows(user, rows);
    const lists = await this.pg.withTransaction((tx) =>
      readLists(tx, tenantId),
    );
    return buildErrorRowsWorkbook(lists, errorRowsValues(rows, output));
  }
}
