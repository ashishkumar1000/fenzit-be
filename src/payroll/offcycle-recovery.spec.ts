import { ErrorCode } from '../common/enums/error-code.enum';
import { assertRecoveryFits, storedTag } from './offcycle-validation';

/**
 * The recovery rules (28-8): the gross is the effective structure's monthly
 * total plus the month's earnings, every sum is integer paise, and a
 * positive-only set never reads the structure.
 */

interface Sums {
  positivePaise?: number;
  recoveryPaise?: number;
  recoveryCount?: number;
}

function buildTx(
  opts: Sums & {
    structure?: { effective_from: string; lines: unknown[] }[] | null;
    name?: string | null;
  } = {},
) {
  const queries: Array<[string, unknown[]?]> = [];
  return {
    queries,
    query(sql: string, params?: unknown[]) {
      queries.push([sql, params]);
      const s = sql.trim().toLowerCase();
      if (s.includes('positive_paise')) {
        return Promise.resolve({
          rows: [
            {
              positive_paise: String(opts.positivePaise ?? 0),
              recovery_paise: String(opts.recoveryPaise ?? 0),
              recovery_count: opts.recoveryCount ?? 0,
            },
          ],
        });
      }
      if (s.includes('from public.salary_structures')) {
        return Promise.resolve({
          rows:
            opts.structure === undefined
              ? [
                  {
                    effective_from: '2026-09-01',
                    lines: [{ componentId: 'basic', amount: '35000.00' }],
                  },
                ]
              : (opts.structure ?? []),
        });
      }
      if (s.includes('from public.memberships')) {
        return Promise.resolve({
          rows: opts.name === null ? [] : [{ name: opts.name ?? 'Asha' }],
        });
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
}

const rejectionOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
    throw new Error('expected a refusal');
  } catch (e) {
    const err = e as { status?: number; getResponse?: () => unknown };
    return {
      status: err.status ?? 0,
      body: (err.getResponse?.() ?? {}) as Record<string, unknown>,
    };
  }
};

describe('assertRecoveryFits (28-8)', () => {
  it('a positive-only set never reads the structure', async () => {
    const tx = buildTx();
    const result = await assertRecoveryFits(tx, 't', 'm', '2026-12', {
      add: [{ amount: 5000 }],
    });
    expect(result).toBeNull();
    expect(
      tx.queries.some((q) => String(q[0]).includes('salary_structures')),
    ).toBe(false);
  });

  it('accepts a recovery exactly at gross', async () => {
    const tx = buildTx();
    const fit = await assertRecoveryFits(tx, 't', 'm', '2026-12', {
      add: [{ amount: -35000 }],
    });
    expect(fit).toEqual({
      grossPaise: 3_500_000,
      otherRecoveriesPaise: 0,
      maxPaise: 3_500_000,
    });
  });

  it('refuses one paise over gross with the exact copy', async () => {
    const tx = buildTx();
    const { status, body } = await rejectionOf(
      assertRecoveryFits(tx, 't', 'm', '2026-12', {
        add: [{ amount: -35000.01 }],
      }),
    );
    expect(status).toBe(422);
    expect(body['error_code']).toBe(ErrorCode.RECOVERY_MORE_THAN_PAY);
    expect(body['message']).toBe(
      'The most you can recover from Asha for December 2026 is ₹35,000.00. Add the rest to next month.',
    );
  });

  it('the month’s earnings raise the gross; an existing recovery lowers the max', async () => {
    const tx = buildTx({ positivePaise: 500_000, recoveryPaise: 1_000_000 });
    const fit = await assertRecoveryFits(tx, 't', 'm', '2026-12', {
      add: [{ amount: -30000 }],
    });
    // 35,000 + 5,000 = 40,000 gross; 10,000 already recovered.
    expect(fit).toEqual({
      grossPaise: 4_000_000,
      otherRecoveriesPaise: 1_000_000,
      maxPaise: 3_000_000,
    });
  });

  it('refuses when the existing recoveries alone already exceed gross', async () => {
    const tx = buildTx({ recoveryPaise: 4_000_000, recoveryCount: 1 });
    const { status, body } = await rejectionOf(
      assertRecoveryFits(tx, 't', 'm', '2026-12', { excludeLineId: 'line-1' }),
    );
    expect(status).toBe(422);
    expect(body['message']).toContain('₹0.00');
  });

  it('excludes the edited line from the sums', async () => {
    const tx = buildTx();
    await assertRecoveryFits(tx, 't', 'm', '2026-12', {
      excludeLineId: 'line-1',
      add: [{ amount: -1000 }],
    });
    const sums = tx.queries.find((q) =>
      String(q[0]).includes('positive_paise'),
    );
    expect(sums?.[1]).toEqual(['t', 'm', '2026-12', 'line-1']);
  });

  it('a set with no effective structure is refused with the setup copy', async () => {
    const tx = buildTx({ structure: null });
    const { status, body } = await rejectionOf(
      assertRecoveryFits(tx, 't', 'm', '2026-12', {
        add: [{ amount: -100 }],
      }),
    );
    expect(status).toBe(422);
    expect(body['message']).toBe(
      "Asha's salary for December 2026 could not be worked out. Fix their salary setup first.",
    );
  });

  it('a nameless employee reads plainly', async () => {
    const tx = buildTx({ structure: null, name: null });
    const { body } = await rejectionOf(
      assertRecoveryFits(tx, 't', 'm', '2026-12', { add: [{ amount: -1 }] }),
    );
    expect(String(body['message'])).toContain("The employee's salary");
  });

  it('an unsafe-integer recovery is refused, never compared as a float', async () => {
    const tx = buildTx();
    const { status, body } = await rejectionOf(
      assertRecoveryFits(tx, 't', 'm', '2026-12', {
        // ₹1,00,00,00,00,00,000 → 1e16 paise, past 2^53.
        add: [{ amount: -100_000_000_000_000 }],
      }),
    );
    expect(status).toBe(422);
    expect(body['error_code']).toBe(ErrorCode.VALIDATION_ERROR);
    expect(String(body['message'])).toBe('amount is too large');
  });

  it('sums several added amounts (the 28-10 batch contract)', async () => {
    const tx = buildTx();
    const fit = await assertRecoveryFits(tx, 't', 'm', '2026-12', {
      add: [{ amount: -10000 }, { amount: -5000 }],
    });
    expect(fit?.grossPaise).toBe(3_500_000);
    const { status } = await rejectionOf(
      assertRecoveryFits(tx, 't', 'm', '2026-12', {
        add: [{ amount: -20000 }, { amount: -20000 }],
      }),
    );
    expect(status).toBe(422);
  });

  it('uses the revision effective for the month, not the newest', async () => {
    const tx = buildTx({
      structure: [
        {
          effective_from: '2026-09-01',
          lines: [{ componentId: 'a', amount: '35000.00' }],
        },
        {
          effective_from: '2027-01-01',
          lines: [{ componentId: 'a', amount: '100000.00' }],
        },
      ],
    });
    const fit = await assertRecoveryFits(tx, 't', 'm', '2026-12', {
      add: [{ amount: -35000 }],
    });
    expect(fit?.grossPaise).toBe(3_500_000);
  });

  it('a structure that exists but does not evaluate is refused with the setup copy', async () => {
    const tx = buildTx({
      structure: [
        {
          effective_from: '2026-09-01',
          // References a component that is not in the structure.
          lines: [
            {
              componentId: 'a',
              formula: { kind: 'component', componentId: 'missing' },
            },
          ],
        },
      ],
    });
    const { status, body } = await rejectionOf(
      assertRecoveryFits(tx, 't', 'm', '2026-12', {
        add: [{ amount: -100 }],
      }),
    );
    expect(status).toBe(422);
    expect(body['message']).toBe(
      "Asha's salary for December 2026 could not be worked out. Fix their salary setup first.",
    );
  });
});

describe('storedTag (28-8)', () => {
  it('a recovery is always bonus, whatever was sent', () => {
    expect(storedTag(-500, 'wage')).toBe('bonus');
    expect(storedTag(-500, undefined)).toBe('bonus');
  });

  it('an earning keeps the requested tag, defaulting to bonus', () => {
    expect(storedTag(500, 'wage')).toBe('wage');
    expect(storedTag(500, 'bonus')).toBe('bonus');
    expect(storedTag(500, undefined)).toBe('bonus');
  });
});
