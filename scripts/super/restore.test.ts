import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import {
  applyRestore,
  previewRestore,
  resolveBackupPath,
  type Db,
} from './restore';
import { projectRef } from './core';

/**
 * The restore guards that make it safe to aim at a live database, pinned
 * without a database: the tmp/-only path rule, the origin-project warning
 * (including absent meta), the missingColumns union across ALL rows of a
 * section, and the consume-only-on-full-restore rule.
 */

const TMP = 'tmp';

function writeBackup(name: string, body: unknown): string {
  mkdirSync(TMP, { recursive: true });
  const file = `${TMP}/${name}`;
  writeFileSync(file, JSON.stringify(body));
  return file;
}

afterAll(() => {
  for (const f of [
    'qa-guard-1.json',
    'qa-guard-2.json',
    'qa-guard-3.json',
    'qa-guard-out.json',
    'purge-backup-tree.json',
    'purge-backup-tree-skip.json',
    'purge-backup-tree-two.json',
    'purge-backup-tree-noid.json',
  ]) {
    rmSync(`${TMP}/${f}`, { force: true });
  }
});

// resolveBackupPath is module-private; the harness re-exports a safe wrapper.
describe('resolveBackupPath (tmp/-only rule)', () => {
  test('accepts bare names and tmp/-relative paths', () => {
    expect(resolveBackupPath('purge-backup-x.json')).toBe(
      'tmp/purge-backup-x.json',
    );
    expect(resolveBackupPath('tmp/purge-backup-x.json')).toBe(
      'tmp/purge-backup-x.json',
    );
  });
  test('rejects paths outside tmp/', () => {
    expect(() => resolveBackupPath('secrets/backup.json')).toThrow(/tmp/);
    expect(() => resolveBackupPath('../backup.json')).toThrow(/tmp/);
    expect(() => resolveBackupPath('/etc/passwd.json')).toThrow(/tmp/);
  });
});

describe('previewRestore guards', () => {
  const stubDb = {
    driver: 'pg',
    query: async (text: string) =>
      text.includes('information_schema.columns')
        ? {
            rows: [
              {
                column_name: 'id',
                data_type: 'uuid',
                is_generated: 'NEVER',
                identity_generation: null,
              },
              {
                column_name: 'note',
                data_type: 'jsonb',
                is_generated: 'NEVER',
                identity_generation: null,
              },
            ],
            rowCount: 2,
          }
        : { rows: [], rowCount: 0 },
    transaction: async () => {
      throw new Error('not used');
    },
    close: async () => undefined,
  } as unknown as Db;

  test('absent meta.project warns as cross-project (unknown origin)', async () => {
    const file = writeBackup('qa-guard-1.json', {
      sections: [{ table: 'users', where: 'id = $1', rows: [] }],
    });
    const p = await previewRestore(stubDb, file);
    expect(p.crossProject).toBe(true);
    expect(p.fromProject).toBeNull();
  });

  test('matching meta.project does not warn', async () => {
    const file = writeBackup('qa-guard-2.json', {
      meta: { project: projectRef() },
      sections: [{ table: 'users', where: 'id = $1', rows: [] }],
    });
    const p = await previewRestore(stubDb, file);
    expect(p.crossProject).toBe(false);
  });

  test('missingColumns unions across ALL rows, not just the first', async () => {
    const file = writeBackup('qa-guard-3.json', {
      meta: { project: projectRef() },
      sections: [
        {
          table: 'users',
          where: 'id = $1',
          rows: [
            { id: 'a', name: 'first' },
            { id: 'b', name: 'second', special: 'only-row-2-has-me' },
          ],
        },
      ],
    });
    const p = await previewRestore(stubDb, file);
    expect(p.planned[0]!.missingColumns).toContain('special');
  });

  test('rejects a table name that is not a plain identifier', async () => {
    const file = writeBackup('qa-guard-out.json', {
      sections: [
        { table: 'users; DROP TABLE users', where: 'id = $1', rows: [] },
      ],
    });
    await expect(previewRestore(stubDb, file)).rejects.toThrow(
      /plain identifier/,
    );
  });
});

describe('applyRestore: the memberships reporting tree', () => {
  // A report inserted before its manager violates memberships (manager_id,
  // tenant_id) RESTRICT, so the edge is deferred until every row is in.
  const cols = ['id', 'user_id', 'tenant_id', 'manager_id'].map(
    (column_name) => ({
      column_name,
      data_type: 'uuid',
      is_generated: 'NEVER',
      identity_generation: null,
    }),
  );
  interface Statement {
    kind: 'insert' | 'update';
    text: string;
    params: unknown[];
  }
  // ONE log for the whole run: the order of INSERTs against the deferred
  // UPDATE is what the FK depends on, so a separate `updates` array would
  // throw that evidence away.
  const makeStub = (log: Statement[], insertRowCount = 1) => {
    const query = async (text: string, params: unknown[] = []) => {
      if (text.includes('information_schema.columns'))
        return { rows: cols, rowCount: cols.length };
      if (text.startsWith('INSERT')) {
        log.push({ kind: 'insert', text, params });
        return { rows: [], rowCount: insertRowCount };
      }
      log.push({ kind: 'update', text, params });
      return { rows: [], rowCount: 1 };
    };
    const tx = {
      driver: 'pg',
      query,
      transaction: (w: (t: unknown) => unknown) => w(tx),
      close: async () => undefined,
    };
    return {
      driver: 'pg',
      query,
      transaction: (w: (t: unknown) => unknown) => w(tx),
      close: async () => undefined,
    } as unknown as Db;
  };
  const insertsOf = (log: Statement[]) =>
    log.filter((s) => s.kind === 'insert');
  const updatesOf = (log: Statement[]) =>
    log.filter((s) => s.kind === 'update');

  test('inserts memberships without manager_id, then sets the edge after every insert', async () => {
    const file = writeBackup('purge-backup-tree.json', {
      meta: { project: projectRef() },
      sections: [
        {
          table: 'memberships',
          where: 'tenant_id = $1',
          rows: [
            {
              id: 'mem-report',
              user_id: 'u1',
              tenant_id: 't',
              manager_id: 'u2',
            },
            {
              id: 'mem-manager',
              user_id: 'u2',
              tenant_id: 't',
              manager_id: null,
            },
          ],
        },
      ],
    });
    const log: Statement[] = [];
    const res = await applyRestore(makeStub(log), file);
    expect(res.inserted).toBe(2);
    // The report row (first) inserts WITHOUT the edge, so it cannot precede its
    // manager; no INSERT ever writes a non-null reporting link.
    expect(insertsOf(log)[0]!.text).not.toContain('manager_id');
    const managerParam = (s: Statement): unknown => {
      const names = s.text
        .slice(s.text.indexOf('(') + 1, s.text.indexOf(')'))
        .split(', ')
        .map((c) => c.replaceAll('"', ''));
      return names.includes('manager_id')
        ? s.params[names.indexOf('manager_id')]
        : undefined;
    };
    expect(
      insertsOf(log)
        .map(managerParam)
        .filter((v) => v != null),
    ).toEqual([]);
    expect(updatesOf(log)).toHaveLength(1);
    expect(updatesOf(log)[0]!.text).toBe(
      'UPDATE public.memberships SET manager_id = $1 WHERE id = $2',
    );
    expect(updatesOf(log)[0]!.params).toEqual(['u2', 'mem-report']);
    // The link is written only once the manager's own row is in — the whole
    // point of the deferral (an UPDATE inside the row loop would abort here).
    const managerInsertAt = log.findIndex(
      (s) => s.kind === 'insert' && s.params.includes('mem-manager'),
    );
    expect(managerInsertAt).toBeGreaterThanOrEqual(0);
    expect(log.indexOf(updatesOf(log)[0]!)).toBeGreaterThan(managerInsertAt);
  });

  test('a membership that already existed keeps its own reporting link', async () => {
    const file = writeBackup('purge-backup-tree-skip.json', {
      meta: { project: projectRef() },
      sections: [
        {
          table: 'memberships',
          where: 'tenant_id = $1',
          rows: [
            {
              id: 'mem-report',
              user_id: 'u1',
              tenant_id: 't',
              manager_id: 'u2',
            },
          ],
        },
      ],
    });
    const log: Statement[] = [];
    await applyRestore(makeStub(log, 0), file);
    expect(updatesOf(log)).toHaveLength(0);
  });

  test('a company backup with own-tenant and cross-tenant membership sections defers every link', async () => {
    const file = writeBackup('purge-backup-tree-two.json', {
      meta: { project: projectRef() },
      sections: [
        {
          table: 'memberships',
          where: 'tenant_id = $1',
          rows: [
            { id: 'm-own', user_id: 'u1', tenant_id: 't', manager_id: 'u3' },
          ],
        },
        {
          table: 'memberships',
          where: 'user_id = ANY($1::uuid[]) and tenant_id <> $2',
          rows: [
            { id: 'm-other', user_id: 'u1', tenant_id: 't2', manager_id: 'u4' },
          ],
        },
      ],
    });
    const log: Statement[] = [];
    const res = await applyRestore(makeStub(log), file);
    expect(res.inserted).toBe(2);
    expect(insertsOf(log).every((s) => !s.text.includes('manager_id'))).toBe(
      true,
    );
    // Sections restore in reverse (parents first), so the cross-tenant one leads.
    expect(updatesOf(log).map((s) => s.params)).toEqual([
      ['u4', 'm-other'],
      ['u3', 'm-own'],
    ]);
  });

  test('a row without an id keeps its link in the INSERT rather than losing it silently', async () => {
    const file = writeBackup('purge-backup-tree-noid.json', {
      meta: { project: projectRef() },
      sections: [
        {
          table: 'memberships',
          where: 'tenant_id = $1',
          rows: [{ user_id: 'u1', tenant_id: 't', manager_id: 'u2' }],
        },
      ],
    });
    const log: Statement[] = [];
    await applyRestore(makeStub(log), file);
    expect(insertsOf(log)[0]!.text).toContain('manager_id');
    expect(updatesOf(log)).toHaveLength(0);
  });
});
