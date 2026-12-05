import { randomUUID } from 'crypto';
import {
  bootWorld,
  IS_REAL_DB,
  must,
  PayrollWorld,
} from './helpers/payroll-world';
import {
  addLine,
  approveAndLock,
  linesOf,
  membershipOf,
  runMonth,
} from './helpers/payroll-world-ops';

/**
 * XP-8 (28-18) AC 4-8 on a real database: concurrency, idempotency, tenant
 * isolation, permissions, and the wording of every refusal. Every non-2xx
 * body seen in the file is collected and checked at the end (AC 8).
 */
jest.setTimeout(240_000);
const maybeIt = IS_REAL_DB ? it : it.skip;
const LINES = '/api/v1/payroll/off-cycle-lines';

describe('extra payment guards (real DB)', () => {
  let w: PayrollWorld;
  let viewer: string;
  const refusals: string[] = [];

  beforeAll(async () => {
    if (!IS_REAL_DB) return;
    w = await bootWorld(
      [
        { key: 'emp', basic: '20000.00' },
        { key: 'other', basic: '20000.00' },
        { key: 'racer', basic: '20000.00' },
      ],
      { months: 2 },
    );
    viewer = randomUUID();
    w.crew.push(viewer);
    must(
      await w.admin.from('users').insert({
        id: viewer,
        country_code: '+91',
        phone_number: `7${Date.now()}9`.slice(-12),
        name: 'xp8 world viewer',
      }),
    );
    must(
      await w.admin.from('memberships').insert({
        user_id: viewer,
        tenant_id: w.tenant,
        role: 'viewer',
        status: 'active',
        employee_code: 'EMP-950',
        is_owner: false,
      }),
    );
  });
  afterAll(async () => {
    if (w) await w.close();
  });

  const call = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    headers: Record<string, string>,
    payload?: unknown,
  ) => {
    const res = await w.app.inject({
      method,
      url,
      headers,
      payload: payload as never,
    });
    if (res.statusCode >= 400) refusals.push(res.body);
    return {
      statusCode: res.statusCode,
      body: res.body ? JSON.parse(res.body) : null,
    };
  };
  const lineId = async (label: string) =>
    (
      await w.pool.query(
        `select id from public.payroll_off_cycle_lines where tenant_id = $1 and label = $2`,
        [w.tenant, label],
      )
    ).rows[0].id as string;

  maybeIt(
    'AC5: the same key and body twice saves one row and answers the same; the same key with another body is 422',
    async () => {
      const payload = {
        membershipId: await membershipOf(w, 'emp'),
        month: w.month,
        label: 'Once only',
        amount: 700,
      };
      const headers = {
        ...w.ownerHeaders(),
        'x-idempotency-key': randomUUID(),
      };
      const first = await call('POST', LINES, headers, payload);
      expect(first.statusCode).toBe(201);
      let logged = 0;
      for (let i = 0; i < 50 && logged === 0; i++) {
        logged = (
          await w.pool.query(
            `select count(*)::int as n from public.idempotency_log where tenant_id = $1`,
            [w.tenant],
          )
        ).rows[0].n;
        if (logged === 0) await new Promise((r) => setTimeout(r, 100));
      }
      expect(logged).toBeGreaterThan(0); // the write is logged after the response; replay needs it
      const second = await call('POST', LINES, headers, payload);
      expect(second.statusCode).toBe(201);
      expect(second.body).toEqual(first.body);
      expect(await linesOf(w, 'emp')).toHaveLength(1);
      const changed = await call('POST', LINES, headers, {
        ...payload,
        amount: 701,
      });
      expect(changed.statusCode).toBe(422);
      expect(changed.body.error_code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(await linesOf(w, 'emp')).toHaveLength(1);
    },
  );

  maybeIt(
    'AC7: a viewer and an employee get 403 on every extra-payment write and read',
    async () => {
      const id = await lineId('Once only');
      const group = randomUUID();
      const body = {
        membershipId: await membershipOf(w, 'emp'),
        month: w.month,
        label: 'Nope',
        amount: 1,
      };
      for (const who of [viewer, w.employees['emp']]) {
        const h = w.headers(who);
        expect((await call('POST', LINES, h, body)).statusCode).toBe(403);
        expect(
          (await call('POST', LINES, h, { ...body, repeatMonths: 2 }))
            .statusCode,
        ).toBe(403);
        expect(
          (await call('PATCH', `${LINES}/${id}`, h, { amount: 5 })).statusCode,
        ).toBe(403);
        expect((await call('DELETE', `${LINES}/${id}`, h)).statusCode).toBe(
          403,
        );
        expect(
          (await call('DELETE', `${LINES}/repeat-groups/${group}`, h))
            .statusCode,
        ).toBe(403);
        expect(
          (await call('GET', `${LINES}?month=${w.month}`, h)).statusCode,
        ).toBe(403);
      }
      expect(await linesOf(w, 'emp')).toEqual([
        { label: 'Once only', amount: '700.00', status: 'staged' },
      ]);
    },
  );

  maybeIt(
    'AC6: another company cannot list, edit, cancel or add against these lines',
    async () => {
      const id = await lineId('Once only');
      const b = w.headers(w.otherOwner);
      const list = await call('GET', `${LINES}?month=${w.month}`, b);
      expect(list.statusCode).toBe(200);
      expect(JSON.stringify(list.body)).not.toContain('Once only');
      expect(
        (await call('PATCH', `${LINES}/${id}`, b, { amount: 5 })).statusCode,
      ).toBe(404);
      expect((await call('DELETE', `${LINES}/${id}`, b)).statusCode).toBe(404);
      const add = await call('POST', LINES, b, {
        membershipId: await membershipOf(w, 'emp'),
        month: w.month,
        label: 'Sneaky',
        amount: 5,
      });
      expect([404, 409, 422]).toContain(add.statusCode);
      expect(JSON.stringify(add.body)).not.toContain('xp8 world'); // no name of the other company's employee
      expect(await linesOf(w, 'emp')).toEqual([
        { label: 'Once only', amount: '700.00', status: 'staged' },
      ]);
      const bs = await call('GET', `/api/v1/payroll/months/${w.month}`, b);
      expect(bs.body.stagedExtras.count).toBe(0);
    },
  );

  maybeIt(
    'AC4: add, edit and cancel while a run is queued or running answer 409 and change nothing',
    async () => {
      const id = await lineId('Once only');
      const { rows } = await w.pool.query(
        `insert into public.payroll_runs (tenant_id, month, status, initiated_by) values ($1, $2, 'running', $3) returning id`,
        [w.tenant, w.month, w.owner],
      );
      try {
        const o = w.ownerHeaders();
        const body = {
          membershipId: await membershipOf(w, 'other'),
          month: w.month,
          label: 'During a run',
          amount: 5,
        };
        for (const r of [
          await call('POST', LINES, o, body),
          await call('PATCH', `${LINES}/${id}`, o, { amount: 5 }),
          await call('DELETE', `${LINES}/${id}`, o),
        ]) {
          expect(r.statusCode).toBe(409);
          expect(r.body.error_code).toBe('PAYROLL_RUN_IN_PROGRESS');
        }
        expect(await linesOf(w, 'other')).toEqual([]);
        expect(await linesOf(w, 'emp')).toEqual([
          { label: 'Once only', amount: '700.00', status: 'staged' },
        ]);
      } finally {
        await w.pool.query(`delete from public.payroll_runs where id = $1`, [
          rows[0].id,
        ]);
      }
    },
  );

  maybeIt(
    'AC7 + AC2: an employee sees their payslip only after the month is locked',
    async () => {
      const run = await runMonth(w);
      expect(run.status).toBe('completed');
      const mine = () =>
        call(
          'GET',
          '/api/v1/payroll/payslips/me',
          w.headers(w.employees['emp']),
        );
      const before = await mine();
      expect(before.statusCode).toBe(200);
      expect(JSON.stringify(before.body)).not.toContain(w.month);
      await approveAndLock(w, run.id);
      const after = await mine();
      expect(JSON.stringify(after.body)).toContain(w.month);
      const one = await call(
        'GET',
        `/api/v1/payroll/payslips/me/${w.month}`,
        w.headers(w.employees['emp']),
      );
      expect(one.statusCode).toBe(200);
      expect(JSON.stringify(one.body)).toContain('Once only');
      const locked = await call('POST', LINES, w.ownerHeaders(), {
        membershipId: await membershipOf(w, 'emp'),
        month: w.month,
        label: 'After lock',
        amount: 5,
      });
      expect(locked.statusCode).toBe(409);
      expect(locked.body.error_code).toBe('PAYROLL_MONTH_LOCKED');
    },
  );

  maybeIt(
    'AC4: an add racing the lock either joins before it (lock refused) or is refused as locked, never Staged in a locked month',
    async () => {
      const run = await runMonth(w, w.second as string);
      expect(run.status).toBe('completed');
      const month = w.second as string;
      // Approved first, so the lock CAN win; otherwise only the refused branch is reachable.
      const approve = await w.app.inject({
        method: 'POST',
        url: `/api/v1/payroll/runs/${run.id}/approve`,
        headers: w.ownerHeaders(),
      });
      expect(approve.statusCode).toBeLessThan(300);
      const [lock, add] = await Promise.all([
        w.app.inject({
          method: 'POST',
          url: `/api/v1/payroll/months/${month}/lock`,
          headers: w.ownerHeaders(),
        }),
        addLine(w, {
          key: 'racer',
          label: 'Racing the lock',
          amount: 900,
          month,
        }),
      ]);
      const staged = await linesOf(w, 'racer', month);
      if (lock.statusCode >= 400) refusals.push(lock.body);
      if (add.statusCode >= 400) refusals.push(JSON.stringify(add.body));
      if (lock.statusCode === 200) {
        expect(add.statusCode).toBe(409);
        expect(staged).toEqual([]);
      } else {
        expect(lock.statusCode).toBe(409);
        expect(JSON.parse(lock.body).error_code).toBe(
          'PAYROLL_EXTRAS_NOT_IN_RUN',
        );
        expect(add.statusCode).toBe(201);
        expect(staged).toHaveLength(1);
      }
    },
  );

  maybeIt(
    'AC8: no refusal in this file shows an id, SQL, a table name, a stack trace or the word off-cycle',
    async () => {
      expect(refusals.length).toBeGreaterThan(10);
      for (const body of refusals) {
        expect(body).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i);
        expect(body).not.toMatch(
          /\b(select .* from|insert into|update \w+ set|delete from)\b/i,
        );
        // error_code values (PAYROLL_...) are the contract; table names are not
        expect(body.replace(/"error_code":"[A-Z_]+"/g, '')).not.toMatch(
          /payroll_|public\.|memberships|audit_log/i,
        );
        expect(body).not.toMatch(/\n\s+at /);
        expect(body).not.toMatch(/off-cycle/i);
      }
    },
  );
});
