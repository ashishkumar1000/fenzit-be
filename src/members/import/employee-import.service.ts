import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { requireTenant } from '../../attendance/attendance-rpc.helpers';
import { PgPoolFactory } from '../../common/pg/pg-pool.factory';
import { RequestUser } from '../../common/interfaces/request-user.interface';
import { buildImportWorkbook, ImportLists } from './employee-import.template';

/**
 * Reads the company's live offices and skills, then builds the template.
 * Archived offices and inactive skills never reach the dropdowns (scenarios §5).
 */
@Injectable()
export class EmployeeImportService {
  constructor(private readonly pg: PgPoolFactory) {}

  async buildTemplate(user: RequestUser): Promise<Buffer> {
    const tenantId = requireTenant(user);
    const lists = await this.pg.withTransaction((tx) =>
      readLists(tx, tenantId),
    );
    return buildImportWorkbook(lists);
  }
}

export async function readLists(
  tx: PoolClient,
  tenantId: string,
): Promise<ImportLists> {
  const offices = await tx.query<{ name: string }>(
    `select o.name from public.attendance_offices o
     where o.tenant_id = $1::uuid and o.archived_at is null
     order by o.name`,
    [tenantId],
  );
  const skills = await tx.query<{ name: string }>(
    `select s.name from public.skills s
     where s.is_active
     order by s.sort_order, s.name`,
  );
  return {
    offices: offices.rows.map((r) => r.name),
    skills: skills.rows.map((r) => r.name),
  };
}
