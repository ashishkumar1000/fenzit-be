import { Injectable } from '@nestjs/common';
import { requireTenant } from '../../attendance/attendance-rpc.helpers';
import { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import { RequestUser } from '../../common/interfaces/request-user.interface';
import { istTodayIso } from '../../reports/registry/report-params.util';
import { dtoToParsedRows, phonesOf } from './employee-import.rows';
import { parseEmployeeFile, type ParsedRow } from './employee-import.parse';
import { loadSnapshot } from './employee-import.snapshot';
import {
  validateRows,
  type ValidationOutput,
} from './employee-import.validate';
import { ImportCheckLimiter } from './import-rate-limit';
import type { ImportRowDto } from './dto/validate-import.dto';

/**
 * Parse, validate and the error-rows check (stories 4, 7). Stateless: nothing
 * is saved. The rate limit (Q-4) applies to all three, per company.
 */
@Injectable()
export class EmployeeImportCheckService {
  private readonly limiter = new ImportCheckLimiter();

  constructor(private readonly pg: PgPoolFactory) {}

  /** Parses an uploaded file and validates every row in one call. */
  async parseAndValidate(
    user: RequestUser,
    file: Buffer,
    contentType: string,
  ): Promise<
    { rows: ParsedRow[]; ignoredColumns: string[] } & ValidationOutput
  > {
    const tenantId = requireTenant(user);
    this.limiter.consume(tenantId);
    const parsed = await parseEmployeeFile(file, contentType);
    const validated = await this.validate(tenantId, parsed.rows);
    return {
      rows: parsed.rows,
      ignoredColumns: parsed.ignoredColumns,
      ...validated,
    };
  }

  /**
   * Validates rows the browser sends back (after the user fixed some cells).
   * A browser row carries no numeric-cell flags: the browser holds text only,
   * so a number that lost its digits in Excel was already caught on parse.
   */
  async validateRows(
    user: RequestUser,
    rows: ImportRowDto[],
  ): Promise<ValidationOutput> {
    const tenantId = requireTenant(user);
    this.limiter.consume(tenantId);
    return this.validate(tenantId, dtoToParsedRows(rows));
  }

  /** Story 7: every row, re-validated on the server (P8); the caller keeps the error ones. The client's results are not trusted. */
  async errorRows(
    user: RequestUser,
    rows: ImportRowDto[],
  ): Promise<{ rows: ImportRowDto[]; output: ValidationOutput }> {
    const tenantId = requireTenant(user);
    this.limiter.consume(tenantId);
    const parsed = dtoToParsedRows(rows);
    const output = await this.validate(tenantId, parsed);
    return { rows, output };
  }

  private async validate(
    tenantId: string,
    rows: ParsedRow[],
  ): Promise<ValidationOutput> {
    const snapshot = await this.pg.withTransaction((tx) =>
      loadSnapshot(tx, tenantId, phonesOf(rows)),
    );
    return validateRows(rows, snapshot, istTodayIso());
  }
}
