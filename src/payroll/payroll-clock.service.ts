import { Injectable } from '@nestjs/common';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { internalError } from './payroll.helpers';

/**
 * "Today" for payroll (SNR1): the company's local date in its timezone
 * (tenants.timezone), from the database clock. The run gate and month
 * status read it here and nowhere else, so tests replace this one provider
 * instead of depending on the real date.
 */
@Injectable()
export class PayrollClock {
  constructor(private readonly pg: PgPoolFactory) {}

  async today(tenantId: string): Promise<string> {
    const res = await this.pg.withTransaction((tx) =>
      tx.query<{ today: string }>(
        `select (now() at time zone t.timezone)::date::text as today
           from public.tenants t
          where t.id = $1::uuid`,
        [tenantId],
      ),
    );
    const today = res.rows[0]?.today;
    if (!today || !/^\d{4}-\d{2}-\d{2}$/.test(today)) {
      throw internalError('Failed to resolve the company date');
    }
    return today;
  }
}
