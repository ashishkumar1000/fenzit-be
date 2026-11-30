import { generateKeyPairSync } from 'crypto';
import { PlayAuthService } from './play-auth.service';
import { PlayEditSession } from './play-edit-session';
import { PlayApiError, PlayUnavailableError, playRequest } from './play-http';

const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const EDITS =
  'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.fenzit/edits';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const SERVICE_ACCOUNT = JSON.stringify({
  client_email: 'release-bot@fenzit-play.iam.gserviceaccount.com',
  private_key: privateKey,
  token_uri: TOKEN_URI,
});

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Lets pending promise callbacks and body reads run to completion. */
async function flush() {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe('PlayEditSession', () => {
  let auth: PlayAuthService;
  let session: PlayEditSession;
  let fetchMock: jest.SpyInstance;
  let steps: string[];
  let nextId: number;
  let createReply: (id: string) => Response;
  let deleteStatus: number;
  let commitStatus: number;
  let probeStatus: number;
  const originalEnv = process.env['GOOGLE_CONSOLE_CREDENTIALS'];

  beforeEach(() => {
    process.env['GOOGLE_CONSOLE_CREDENTIALS'] = SERVICE_ACCOUNT;
    auth = new PlayAuthService();
    session = new PlayEditSession(auth);
    steps = [];
    nextId = 0;
    createReply = (id) => json({ id });
    deleteStatus = 204;
    commitStatus = 204;
    probeStatus = 200;

    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = urlOf(input);
        const method = init?.method ?? 'GET';
        if (url === TOKEN_URI) {
          return Promise.resolve(
            json({ access_token: 'tok', expires_in: 3600 }),
          );
        }
        if (url === EDITS && method === 'POST') {
          const id = `edit-${++nextId}`;
          steps.push(`insert:${id}`);
          return Promise.resolve(createReply(id));
        }
        if (url.endsWith(':commit')) {
          const id = url.slice(EDITS.length + 1, -':commit'.length);
          steps.push(`commit:${id}`);
          return Promise.resolve(new Response(null, { status: commitStatus }));
        }
        if (method === 'DELETE') {
          steps.push(`delete:${url.slice(EDITS.length + 1)}`);
          return Promise.resolve(new Response(null, { status: deleteStatus }));
        }
        if (method === 'GET' && url.startsWith(`${EDITS}/`)) {
          return Promise.resolve(json({}, probeStatus));
        }
        return Promise.reject(new Error(`unexpected call ${method} ${url}`));
      });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalEnv === undefined)
      delete process.env['GOOGLE_CONSOLE_CREDENTIALS'];
    else process.env['GOOGLE_CONSOLE_CREDENTIALS'] = originalEnv;
  });

  it('gives the callback the edit URL and bearer header, and returns its value', async () => {
    const result = await session.withEdit(async (edit) => {
      expect(edit.url).toBe(`${EDITS}/edit-1`);
      expect(edit.headers.authorization).toBe('Bearer tok');
      return 'done';
    });
    expect(result).toBe('done');
    // Not committed, so the edit is cleaned up after the callback.
    expect(steps).toEqual(['insert:edit-1', 'delete:edit-1']);
  });

  it('runs two concurrent calls strictly one after another', async () => {
    const gate = deferred();
    const first = session.withEdit(async (edit) => {
      steps.push('first-body');
      await gate.promise;
      await edit.commit();
      return 'a';
    });
    const second = session.withEdit(async (edit) => {
      steps.push('second-body');
      await edit.commit();
      return 'b';
    });

    await flush();
    // The second edit must not be opened while the first is still running.
    expect(steps).toEqual(['insert:edit-1', 'first-body']);

    gate.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual(['a', 'b']);
    expect(steps).toEqual([
      'insert:edit-1',
      'first-body',
      'commit:edit-1',
      'insert:edit-2',
      'second-body',
      'commit:edit-2',
    ]);
  });

  it('deletes an uncommitted edit and rethrows when the callback fails', async () => {
    const boom = new Error('boom');
    await expect(
      session.withEdit(async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(steps).toEqual(['insert:edit-1', 'delete:edit-1']);
  });

  it('does not delete an edit that was committed', async () => {
    await session.withEdit(async (edit) => {
      await edit.commit();
    });
    expect(steps).toEqual(['insert:edit-1', 'commit:edit-1']);
  });

  it('does not delete a committed edit when the callback throws after commit', async () => {
    await expect(
      session.withEdit(async (edit) => {
        await edit.commit();
        throw new Error('after commit');
      }),
    ).rejects.toThrow('after commit');
    expect(steps).toEqual(['insert:edit-1', 'commit:edit-1']);
  });

  it('deletes the edit when the commit itself fails, because it is not committed', async () => {
    commitStatus = 500;
    await expect(
      session.withEdit(async (edit) => {
        await edit.commit();
      }),
    ).rejects.toBeInstanceOf(PlayApiError);
    expect(steps).toEqual(['insert:edit-1', 'commit:edit-1', 'delete:edit-1']);
  });

  it('keeps the original error when the cleanup DELETE also fails', async () => {
    deleteStatus = 500;
    await expect(
      session.withEdit(async () => {
        throw new Error('original');
      }),
    ).rejects.toThrow('original');
  });

  it('does not block the next queued call when the first one fails', async () => {
    const results = await Promise.allSettled([
      session.withEdit(async () => {
        throw new Error('first failed');
      }),
      session.withEdit(async () => 'ok'),
    ]);
    expect(results[0]).toMatchObject({ status: 'rejected' });
    expect(results[1]).toEqual({ status: 'fulfilled', value: 'ok' });
    // The second edit opens only after the first was cleaned up.
    expect(steps).toEqual([
      'insert:edit-1',
      'delete:edit-1',
      'insert:edit-2',
      'delete:edit-2',
    ]);
  });

  it('throws PlayUnavailableError and deletes nothing when Play returns no edit id', async () => {
    createReply = () => json({});
    const body = jest.fn();
    await expect(session.withEdit(body)).rejects.toBeInstanceOf(
      PlayUnavailableError,
    );
    expect(body).not.toHaveBeenCalled();
    expect(steps.some((s) => s.startsWith('delete'))).toBe(false);
  });

  it('throws PlayUnavailableError when Play returns an empty edit id', async () => {
    createReply = () => json({ id: '' });
    await expect(session.withEdit(async () => 'x')).rejects.toBeInstanceOf(
      PlayUnavailableError,
    );
    expect(steps.some((s) => s.startsWith('delete'))).toBe(false);
  });

  it('throws PlayUnavailableError when Play answers the create with no body', async () => {
    createReply = () => new Response(null, { status: 204 });
    await expect(session.withEdit(async () => 'x')).rejects.toBeInstanceOf(
      PlayUnavailableError,
    );
  });

  it('forgets the token when the callback gets a 401 from Google', async () => {
    probeStatus = 401;
    const forget = jest.spyOn(auth, 'forgetToken');
    await expect(
      session.withEdit(async (edit) => {
        await playRequest(`${edit.url}/tracks/production`, {
          headers: edit.headers,
        });
      }),
    ).rejects.toBeInstanceOf(PlayApiError);
    expect(forget).toHaveBeenCalledTimes(1);
    // The edit is still cleaned up after a 401.
    expect(steps).toContain('delete:edit-1');
  });

  it('keeps the token when the callback gets a non-401 error from Google', async () => {
    probeStatus = 500;
    const forget = jest.spyOn(auth, 'forgetToken');
    await expect(
      session.withEdit(async (edit) => {
        await playRequest(`${edit.url}/tracks/production`, {
          headers: edit.headers,
        });
      }),
    ).rejects.toBeInstanceOf(PlayApiError);
    expect(forget).not.toHaveBeenCalled();
  });

  it('keeps the token when the callback fails with a plain error', async () => {
    const forget = jest.spyOn(auth, 'forgetToken');
    await expect(
      session.withEdit(async () => {
        throw new Error('plain');
      }),
    ).rejects.toThrow('plain');
    expect(forget).not.toHaveBeenCalled();
  });
});
