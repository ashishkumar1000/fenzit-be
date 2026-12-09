import { randomUUID } from 'crypto';
import {
  bootWorld,
  IS_REAL_DB,
  PayrollWorld,
  WORLD_PREFIX,
} from './helpers/payroll-world';
import { membershipOf } from './helpers/payroll-world-ops';
import {
  auditCount,
  getJson,
  putEsiConfig,
  putJson,
  setEsiNumber,
} from './helpers/esi-world';

/**
 * ESI-5 (access half): who may use the ESI endpoints, exclusions, company
 * isolation, the ESI number and the import column, on a real database.
 */
jest.setTimeout(240_000);
const maybeIt = IS_REAL_DB ? it : it.skip;
const CONFIG = '/api/v1/payroll/esi-config';

describe('ESI access, exclusions and the ESI number (real DB)', () => {
  let w: PayrollWorld;
  beforeAll(async () => {
    if (!IS_REAL_DB) return;
    w = await bootWorld([
      { key: 'withIp', basic: '10000.00' },
      { key: 'noIp', basic: '10000.00' },
      { key: 'gone', basic: '10000.00' },
    ]);
    await setEsiNumber(w, 'withIp', '1234567890');
    await setEsiNumber(w, 'gone', '1234567891');
    expect((await putEsiConfig(w, `${w.month}-01`)).statusCode).toBe(200);
  });
  afterAll(async () => {
    if (w) await w.close();
  });
  const eff = () => `${w.month}-01`;

  const exUrl = (id: string) => `/api/v1/payroll/employees/${id}/esi-exclusion`;
  /** People currently stopped from ESI (a toggled-off row stays, as false). */
  const stoppedCount = async () =>
    Number(
      (
        await w.pool.query(
          `select count(*)::int as n from public.payroll_esi_exclusions where tenant_id = $1 and excluded`,
          [w.tenant],
        )
      ).rows[0].n,
    );
  const rowCount = async (table: string) =>
    Number(
      (
        await w.pool.query(
          `select count(*)::int as n from public.${table} where tenant_id = $1`,
          [w.tenant],
        )
      ).rows[0].n,
    );

  maybeIt(
    'only a company admin may use any ESI endpoint, and nothing is written',
    async () => {
      const emp = w.headers(w.employees['withIp']);
      const id = w.employees['withIp'];
      const overrideBody = {
        month: w.month,
        field: 'esi_employee',
        amount: '1.00',
        acknowledgedLiability: true,
      };
      const configRows = await rowCount('payroll_esi_config');
      expect((await getJson(w, CONFIG, emp)).statusCode).toBe(403);
      expect(
        (await putEsiConfig(w, eff(), { rounding: 'none' }, emp)).statusCode,
      ).toBe(403);
      expect(
        (await getJson(w, '/api/v1/payroll/esi-exclusions', emp)).statusCode,
      ).toBe(403);
      expect((await getJson(w, exUrl(id), emp)).statusCode).toBe(403);
      expect(
        (await putJson(w, exUrl(id), { excluded: true }, emp)).statusCode,
      ).toBe(403);
      expect(
        (
          await putJson(
            w,
            `/api/v1/payroll/employees/${id}/run-override`,
            overrideBody,
            emp,
          )
        ).statusCode,
      ).toBe(403);
      // the refused writes left nothing behind
      expect(await rowCount('payroll_esi_config')).toBe(configRows);
      expect((await getJson(w, CONFIG)).body.rows[0].rounding).toBe('up');
      expect(await stoppedCount()).toBe(0);
      expect(await rowCount('payroll_run_overrides')).toBe(0);
      // no token at all
      for (const [method, url] of [
        ['GET', CONFIG],
        ['PUT', CONFIG],
        ['GET', '/api/v1/payroll/esi-exclusions'],
        ['PUT', exUrl(id)],
      ] as const) {
        expect((await w.app.inject({ method, url })).statusCode).toBe(401);
      }
    },
  );

  maybeIt('exclusions: no ESI number is refused, a number works', async () => {
    const noIp = w.employees['noIp'];
    const withIp = w.employees['withIp'];
    expect((await putJson(w, exUrl(noIp), { excluded: true })).statusCode).toBe(
      422,
    );
    expect((await getJson(w, exUrl(noIp))).body.excluded).toBe(false);
    const ok = await putJson(w, exUrl(withIp), { excluded: true });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.excluded).toBe(true);
    const list = (await getJson(w, '/api/v1/payroll/esi-exclusions')).body;
    const mWith = await membershipOf(w, 'withIp');
    const mNo = await membershipOf(w, 'noIp');
    expect(list.membershipIds).toContain(mWith);
    expect(list.configuredMembershipIds).toContain(mWith);
    expect(list.missingEsiNumberMembershipIds).toContain(mNo);
    expect(await auditCount(w, 'payroll.esi_exclusion_set')).toBe(1);
    const off = await putJson(w, exUrl(withIp), { excluded: false });
    expect(off.body.excluded).toBe(false);
    expect(
      (await getJson(w, '/api/v1/payroll/esi-exclusions')).body.membershipIds,
    ).not.toContain(mWith);
    expect(
      (await putJson(w, exUrl(withIp), { excluded: 'yes' })).statusCode,
    ).toBe(422);
    // a malformed or unknown id never reaches the database as a 500
    expect(
      (await putJson(w, exUrl('not-a-uuid'), { excluded: true })).statusCode,
    ).toBe(400);
    expect(
      (await putJson(w, exUrl(randomUUID()), { excluded: true })).statusCode,
    ).toBe(404);
  });

  maybeIt(
    'exclusions: a removed employee is refused and nothing is written',
    async () => {
      const gone = w.employees['gone'];
      const setStatus = (status: string) =>
        w.pool.query(
          `update public.memberships set status = $3 where tenant_id = $1 and user_id = $2`,
          [w.tenant, gone, status],
        );
      await setStatus('removed');
      try {
        const res = await putJson(w, exUrl(gone), { excluded: true });
        expect(res.statusCode).toBe(422);
        expect(await stoppedCount()).toBe(0);
      } finally {
        await setStatus('active');
      }
      expect((await getJson(w, exUrl(gone))).body.excluded).toBe(false);
    },
  );

  maybeIt(
    "tenant isolation: another company's owner gets nowhere",
    async () => {
      const other = w.headers(w.otherOwner);
      const id = w.employees['withIp'];
      const mid = await membershipOf(w, 'withIp');
      expect((await getJson(w, CONFIG, other)).body.rows).toEqual([]);
      expect(
        (await putJson(w, exUrl(id), { excluded: true }, other)).statusCode,
      ).toBe(404);
      expect((await getJson(w, exUrl(id), other)).statusCode).toBe(404);
      expect(
        (
          await putJson(
            w,
            `/api/v1/payroll/employees/${id}/run-override`,
            {
              month: w.month,
              field: 'esi_employee',
              amount: '1.00',
              acknowledgedLiability: true,
            },
            other,
          )
        ).statusCode,
      ).toBe(404);
      expect(await stoppedCount()).toBe(0);
      expect(await rowCount('payroll_run_overrides')).toBe(0);
      // the other company's lists never carry our people
      const theirs = (await getJson(w, '/api/v1/payroll/esi-exclusions', other))
        .body;
      expect(JSON.stringify(theirs)).not.toContain(mid);
      // the other company saves DIFFERENT rules for the same date: ours stay ours
      expect(
        (await putEsiConfig(w, eff(), { rounding: 'nearest' }, other))
          .statusCode,
      ).toBe(200);
      const mine = (await getJson(w, CONFIG)).body.rows;
      expect(mine).toHaveLength(1);
      expect(mine[0].rounding).toBe('up');
      const their = (await getJson(w, CONFIG, other)).body.rows;
      expect(their).toHaveLength(1);
      expect(their[0].rounding).toBe('nearest');
      // the composite key refuses a row that mixes tenants (foreign-key violation)
      await expect(
        w.pool.query(
          `insert into public.payroll_esi_exclusions (tenant_id, membership_id, excluded) values ($1, $2, true)`,
          [w.otherTenant, mid],
        ),
      ).rejects.toMatchObject({ code: '23503' });
    },
  );

  maybeIt('the ESI number must be exactly 10 digits', async () => {
    const userId = w.employees['noIp'];
    const patch = (esiNumber: unknown, headers = w.ownerHeaders()) =>
      w.app.inject({
        method: 'PATCH',
        url: `/api/v1/members/${userId}/employment`,
        headers,
        payload: { esiNumber } as never,
      });
    const stored = async () =>
      (
        await w.pool.query<{ esi_number: string | null }>(
          `select esi_number from public.memberships where tenant_id = $1 and user_id = $2`,
          [w.tenant, userId],
        )
      ).rows[0].esi_number;
    for (const bad of [
      '123456789',
      '12345678901',
      'abcdefghij',
      '12345 6789',
      '123456789\n',
      '١٢٣٤٥٦٧٨٩٠',
      1234567899,
    ]) {
      expect((await patch(bad)).statusCode).toBe(422);
    }
    expect(await stored()).toBeNull();
    const ok = await patch('1234567899');
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).esiNumber).toBe('1234567899');
    expect(await stored()).toBe('1234567899');
    expect((await patch(null)).statusCode).toBe(200);
    expect(await stored()).toBeNull();
    expect((await patch('1234567899')).statusCode).toBe(200);
    expect((await patch('')).statusCode).toBe(200);
    expect(await stored()).toBeNull(); // '' clears, never stores an empty string
    expect(
      (await patch('1234567899', w.headers(w.employees['withIp']))).statusCode,
    ).toBe(403);
    expect(
      (await patch('1234567899', w.headers(w.otherOwner))).statusCode,
    ).toBeGreaterThanOrEqual(403);
    expect(await stored()).toBeNull();
  });

  maybeIt(
    'a deduction head named ESI is refused; an ordinary name is not',
    async () => {
      const heads = () => rowCount('payroll_deduction_heads');
      const create = (name: string) =>
        w.app.inject({
          method: 'POST',
          url: '/api/v1/payroll/deduction-heads',
          headers: w.ownerHeaders(),
          payload: {
            name,
            kind: 'flat',
            amount: '100.00',
            effectiveFrom: eff(),
          },
        });
      const before = await heads();
      for (const name of ['ESI', 'esi contribution', ' Esi ']) {
        expect((await create(name)).statusCode).toBe(422);
      }
      expect(await heads()).toBe(before); // nothing written
      expect((await create('Canteen')).statusCode).toBe(201); // the payload itself is valid
      expect(await heads()).toBe(before + 1);
    },
  );

  maybeIt(
    'the import checks the ESI number, saves a good one, and a blank never wipes it',
    async () => {
      const stamp = String(Date.now()).slice(-6);
      const mobileBad = `90${stamp}21`;
      const mobileGood = `90${stamp}22`;
      const row = (rowNumber: number, mobile: string, esiNumber?: string) => ({
        rowNumber,
        fullName: `${WORLD_PREFIX} import ${rowNumber}`,
        mobile,
        ...(esiNumber === undefined ? {} : { esiNumber }),
      });
      const post = (
        url: string,
        payload: unknown,
        extra: Record<string, string> = {},
      ) =>
        w.app.inject({
          method: 'POST',
          url,
          headers: { ...w.ownerHeaders(), ...extra },
          payload: payload as never,
        });
      const check = await post('/api/v1/members/import/validate', {
        rows: [row(2, mobileBad, '12345'), row(3, mobileGood, '9876543210')],
      });
      expect(check.statusCode).toBe(200);
      const results = JSON.parse(check.body).results as Array<{
        rowNumber: number;
      }>;
      expect(JSON.stringify(results.find((r) => r.rowNumber === 2))).toMatch(
        /ESI number must contain exactly 10 numbers/,
      );
      expect(
        JSON.stringify(results.find((r) => r.rowNumber === 3)),
      ).not.toMatch(/ESI number/);

      const runImport = async (rows: unknown[]) => {
        const commit = await post(
          '/api/v1/members/import/commit',
          { fileName: 'esi.xlsx', inviteMode: 'later', rows },
          { 'x-idempotency-key': randomUUID() },
        );
        expect(commit.statusCode).toBe(202);
        const batchId = JSON.parse(commit.body).batchId as string;
        const deadline = Date.now() + 60_000;
        for (;;) {
          const b = await getJson(
            w,
            `/api/v1/members/import/batches/${batchId}`,
          );
          if (
            ['done', 'failed', 'partial', 'completed'].includes(b.body.status)
          )
            return b.body.status as string;
          if (Date.now() > deadline) throw new Error('import did not finish');
          await new Promise((r) => setTimeout(r, 400));
        }
      };
      const find = async (name: string) =>
        (
          await w.pool.query<{ id: string; esi_number: string | null }>(
            `select u.id, m.esi_number from public.memberships m join public.users u on u.id = m.user_id
            where m.tenant_id = $1 and u.name = $2`,
            [w.tenant, name],
          )
        ).rows;
      try {
        // an invalid number sent straight to commit (skipping validate) is not stored
        await runImport([row(2, mobileBad, '12345')]);
        for (const r of await find(`${WORLD_PREFIX} import 2`)) {
          w.crew.push(r.id);
          expect(r.esi_number).toBeNull();
        }
        expect(await runImport([row(3, mobileGood, '9876543210')])).toBe(
          'done',
        );
        const created = await find(`${WORLD_PREFIX} import 3`);
        expect(created).toHaveLength(1);
        w.crew.push(created[0].id);
        expect(created[0].esi_number).toBe('9876543210');
        // the same person again with the ESI cell blank: the stored number stays
        await runImport([row(3, mobileGood)]);
        expect((await find(`${WORLD_PREFIX} import 3`))[0].esi_number).toBe(
          '9876543210',
        );
      } finally {
        for (const r of await find(`${WORLD_PREFIX} import 2`))
          w.crew.push(r.id);
        for (const r of await find(`${WORLD_PREFIX} import 3`))
          w.crew.push(r.id);
      }
    },
  );
});
