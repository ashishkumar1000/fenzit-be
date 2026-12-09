import * as XLSX from 'xlsx';
import { IS_REAL_DB, PayrollWorld } from './helpers/payroll-world';
import { runMonth } from './helpers/payroll-world-ops';
import { putJson, setEsiNumber } from './helpers/esi-world';
import { bootEsiRunWorld, SCENARIOS } from './helpers/esi-run-world';

/**
 * ESI-6: the ESIC monthly-contribution (MC) download on a real database.
 * Reuses the ESI run world (month 1 on the government rules).
 */
jest.setTimeout(300_000);
const maybeIt = IS_REAL_DB ? it : it.skip;

describe('ESIC MC export (real DB)', () => {
  let w: PayrollWorld;
  const ipOf = (key: string) =>
    `55${String(SCENARIOS.findIndex((s) => s.key === key)).padStart(8, '0')}`;
  const get = (
    month: string,
    headers: Record<string, string> = w.ownerHeaders(),
  ) =>
    w.app.inject({
      method: 'GET',
      url: `/api/v1/payroll/esi/mc-export?month=${month}`,
      headers,
    });
  const grid = (res: { rawPayload: Buffer }) => {
    const wb = XLSX.read(res.rawPayload, { type: 'buffer', raw: true });
    return XLSX.utils.sheet_to_json<string[]>(wb.Sheets[wb.SheetNames[0]], {
      header: 1,
      raw: true,
      blankrows: false,
    });
  };

  const nameOf = async (key: string) =>
    (
      await w.pool.query<{ name: string }>(
        `select name from public.users where id = $1`,
        [w.employees[key]],
      )
    ).rows[0].name;

  beforeAll(async () => {
    if (!IS_REAL_DB) return;
    w = await bootEsiRunWorld();
  });
  afterAll(async () => {
    if (w) await w.close();
  });

  maybeIt('a month with no payslips is a plain 404', async () => {
    const res = await get(w.month);
    expect(res.statusCode).toBe(404);
  });

  maybeIt('a missing month is refused with 422', async () => {
    const res = await w.app.inject({
      method: 'GET',
      url: '/api/v1/payroll/esi/mc-export',
      headers: w.ownerHeaders(),
    });
    expect(res.statusCode).toBe(422);
  });

  maybeIt('bad months are refused with 422', async () => {
    for (const m of ['2026-13', 'x', '', '2026-1', '2026-00']) {
      expect((await get(m)).statusCode).toBe(422);
    }
  });

  maybeIt('only a company admin may download', async () => {
    const res = await get(w.month, w.headers(w.employees['e150']));
    expect(res.statusCode).toBe(403);
    const anon = await w.app.inject({
      method: 'GET',
      url: `/api/v1/payroll/esi/mc-export?month=${w.month}`,
    });
    expect(anon.statusCode).toBe(401);
  });

  maybeIt(
    'lists exactly the insured people, as Text, after a run',
    async () => {
      await runMonth(w);
      const res = await get(w.month);
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-disposition']).toContain(
        `esic-mc-${w.month}.xls`,
      );
      expect([...res.rawPayload.subarray(0, 4)]).toEqual([
        0xd0, 0xcf, 0x11, 0xe0,
      ]);
      const rows = grid(res).slice(1);
      const byIp = new Map(rows.map((r) => [r[0], r]));
      expect(Number(res.headers['x-esi-mc-rows'])).toBe(rows.length);

      // insured: contract wage under the ceiling, with a number, not excluded
      for (const k of ['e150', 'atCeiling', 'lowPaid', 'highPaid', 'frac']) {
        const r = byIp.get(ipOf(k));
        expect(r).toBeDefined();
        expect(r![4]).toBe('0');
        expect(r![5] ?? '').toBe('');
      }
      expect(byIp.get(ipOf('e150'))![3]).toBe('20000');
      // not insured: over the ceiling, no number, stopped by the owner
      expect(byIp.has(ipOf('overCeiling'))).toBe(false);
      expect(byIp.has(ipOf('excluded'))).toBe(false);
      expect(rows.every((r) => /^\d{10}$/.test(r[0]))).toBe(true);
      // the late joiner is listed on the days actually paid (whole number)
      const joiner = byIp.get(ipOf('joiner'))!;
      expect(joiner[2]).toMatch(/^\d+$/);
      expect(Number(joiner[2])).toBeLessThan(31);
      expect(Number(joiner[2])).toBeGreaterThan(0);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(byIp.get(ipOf('frac'))![3]).toBe('20500');

      const warnings = JSON.parse(
        decodeURIComponent(res.headers['x-esi-mc-warnings'] as string),
      );
      expect(Array.isArray(warnings)).toBe(true);
    },
  );

  maybeIt('a malformed ESI number is left out and named', async () => {
    await setEsiNumber(w, 'e150', '12345');
    const res = await get(w.month);
    const rows = grid(res).slice(1);
    expect(rows.every((r) => /^\d{10}$/.test(r[0]))).toBe(true);
    expect(rows.some((r) => r[3] === '20000' && r[0] === ipOf('e150'))).toBe(
      false,
    );
    const warnings: string[] = JSON.parse(
      decodeURIComponent(res.headers['x-esi-mc-warnings'] as string),
    );
    expect(warnings.join(' ')).toContain('not 10 digits');
    expect(warnings.join(' ')).toContain(await nameOf('e150'));
    await setEsiNumber(w, 'e150', ipOf('e150'));
  });

  maybeIt('excluding someone after the run drops them', async () => {
    const r = await putJson(
      w,
      `/api/v1/payroll/employees/${w.employees['highPaid']}/esi-exclusion`,
      { excluded: true },
    );
    expect(r.statusCode).toBe(200);
    const rows = grid(await get(w.month)).slice(1);
    expect(rows.some((x) => x[0] === ipOf('highPaid'))).toBe(false);
  });

  maybeIt('another company cannot read this one', async () => {
    // the stranger's company has no payslips, so it sees none of ours
    const res = await get(w.month, w.headers(w.otherOwner));
    expect(res.statusCode).toBe(404);
  });
});
