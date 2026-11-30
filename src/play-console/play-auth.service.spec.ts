import { createVerify, generateKeyPairSync } from 'crypto';
import { PlayAuthService } from './play-auth.service';
import { PlayUnavailableError } from './play-http';

const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const ENV_KEY = 'GOOGLE_CONSOLE_CREDENTIALS';
const CLIENT_EMAIL = 'release-bot@fenzit-play.iam.gserviceaccount.com';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const serviceAccount = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    client_email: CLIENT_EMAIL,
    private_key: privateKey,
    token_uri: TOKEN_URI,
    ...overrides,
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

/** The assertion form field from a recorded token POST. */
function assertionOf(init: RequestInit | undefined): string {
  return new URLSearchParams(init?.body as URLSearchParams).get('assertion')!;
}

function decodePart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

describe('PlayAuthService', () => {
  let service: PlayAuthService;
  let fetchMock: jest.SpyInstance;
  let tokenReply: () => Response;
  const originalEnv = process.env[ENV_KEY];

  const tokenCalls = () =>
    fetchMock.mock.calls.filter(([input]) => urlOf(input) === TOKEN_URI);

  beforeEach(() => {
    process.env[ENV_KEY] = serviceAccount();
    service = new PlayAuthService();
    tokenReply = () => json({ access_token: 'tok-1', expires_in: 3600 });
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input: RequestInfo | URL) => {
        if (urlOf(input) === TOKEN_URI) return Promise.resolve(tokenReply());
        return Promise.reject(new Error(`unexpected call ${urlOf(input)}`));
      });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalEnv === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = originalEnv;
  });

  describe('token exchange', () => {
    it('signs a JWT with both Play scopes and posts it with the jwt-bearer grant', async () => {
      await expect(service.accessToken()).resolves.toBe('tok-1');

      expect(tokenCalls()).toHaveLength(1);
      const [, init] = tokenCalls()[0];
      const body = new URLSearchParams(init?.body as URLSearchParams);
      expect(body.get('grant_type')).toBe(
        'urn:ietf:params:oauth:grant-type:jwt-bearer',
      );

      const assertion = assertionOf(init);
      const [header, claims, signature] = assertion.split('.');
      expect(decodePart(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
      const payload = decodePart(claims);
      expect(payload['iss']).toBe(CLIENT_EMAIL);
      expect(payload['aud']).toBe(TOKEN_URI);
      expect(String(payload['scope']).split(' ').sort()).toEqual([
        'https://www.googleapis.com/auth/androidpublisher',
        'https://www.googleapis.com/auth/playdeveloperreporting',
      ]);
      expect(payload['exp'] as number).toBe((payload['iat'] as number) + 3600);

      const verifier = createVerify('RSA-SHA256');
      verifier.update(`${header}.${claims}`);
      expect(verifier.verify(publicKey, signature, 'base64url')).toBe(true);
    });

    it('caches the token and does not sign in again on the second call', async () => {
      await service.accessToken();
      await expect(service.accessToken()).resolves.toBe('tok-1');
      expect(tokenCalls()).toHaveLength(1);
    });

    it('signs in again once the token is inside the 60 second refresh margin', async () => {
      const start = 1_800_000_000_000;
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      await service.accessToken();

      // 61 s before expiry: still outside the margin, reuse the token.
      now.mockReturnValue(start + 3_539_000);
      tokenReply = () => json({ access_token: 'tok-2', expires_in: 3600 });
      await expect(service.accessToken()).resolves.toBe('tok-1');
      expect(tokenCalls()).toHaveLength(1);

      // 59 s before expiry: inside the margin, refetch.
      now.mockReturnValue(start + 3_541_000);
      await expect(service.accessToken()).resolves.toBe('tok-2');
      expect(tokenCalls()).toHaveLength(2);
    });

    it('refetches at exactly the 60 second margin (the edge is not reused)', async () => {
      const start = 1_800_000_000_000;
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      await service.accessToken();
      now.mockReturnValue(start + 3_540_000);
      tokenReply = () => json({ access_token: 'tok-2', expires_in: 3600 });
      await expect(service.accessToken()).resolves.toBe('tok-2');
      expect(tokenCalls()).toHaveLength(2);
    });

    it('refetches when the token has fully expired', async () => {
      const start = 1_800_000_000_000;
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      await service.accessToken();
      now.mockReturnValue(start + 3_601_000);
      tokenReply = () => json({ access_token: 'tok-2', expires_in: 3600 });
      await expect(service.accessToken()).resolves.toBe('tok-2');
      expect(tokenCalls()).toHaveLength(2);
    });

    it('throws PlayUnavailableError when the token response has no access_token', async () => {
      tokenReply = () => json({ expires_in: 3600 });
      await expect(service.accessToken()).rejects.toBeInstanceOf(
        PlayUnavailableError,
      );
    });

    it('does not cache a failed sign-in, so the next call tries again', async () => {
      tokenReply = () => json({ error: 'invalid_grant' }, 400);
      await expect(service.accessToken()).rejects.toBeInstanceOf(
        PlayUnavailableError,
      );
      tokenReply = () => json({ access_token: 'tok-ok', expires_in: 3600 });
      await expect(service.accessToken()).resolves.toBe('tok-ok');
    });
  });

  describe('forgetToken', () => {
    it('makes the next call sign in again', async () => {
      await service.accessToken();
      service.forgetToken();
      tokenReply = () => json({ access_token: 'tok-2', expires_in: 3600 });
      await expect(service.accessToken()).resolves.toBe('tok-2');
      expect(tokenCalls()).toHaveLength(2);
    });
  });

  describe('credential handling', () => {
    it('throws PlayUnavailableError without any fetch when the env var is unset', async () => {
      delete process.env[ENV_KEY];
      await expect(service.accessToken()).rejects.toBeInstanceOf(
        PlayUnavailableError,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      ['an attacker host', 'https://evil.example/token'],
      ['Google, but plain http', 'http://oauth2.googleapis.com/token'],
      [
        'a lookalike Google host',
        'https://oauth2.googleapis.com.evil.example/token',
      ],
    ])(
      'refuses to sign a JWT for a token_uri on %s, with no fetch',
      async (_n, tokenUri) => {
        process.env[ENV_KEY] = serviceAccount({ token_uri: tokenUri });
        const error = await service.accessToken().catch((e) => e);
        expect(error).toBeInstanceOf(PlayUnavailableError);
        expect(error.message).toContain("token_uri is not Google's");
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it('never falls back to the CI service account (PLAY_SERVICE_ACCOUNT_JSON)', async () => {
      delete process.env[ENV_KEY];
      process.env['PLAY_SERVICE_ACCOUNT_JSON'] = serviceAccount();
      try {
        await expect(service.accessToken()).rejects.toBeInstanceOf(
          PlayUnavailableError,
        );
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        delete process.env['PLAY_SERVICE_ACCOUNT_JSON'];
      }
    });

    it('treats an empty env var as unset', async () => {
      process.env[ENV_KEY] = '';
      await expect(service.accessToken()).rejects.toBeInstanceOf(
        PlayUnavailableError,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      ['not JSON at all', `-----BEGIN PRIVATE KEY-----\n${privateKey}`],
      ['client_email missing', serviceAccount({ client_email: undefined })],
      ['private_key missing', serviceAccount({ private_key: undefined })],
      ['token_uri missing', serviceAccount({ token_uri: undefined })],
      ['client_email empty', serviceAccount({ client_email: '' })],
    ])(
      'throws PlayUnavailableError when the env var is %s, without leaking the key',
      async (_label, raw) => {
        process.env[ENV_KEY] = raw;
        const error = await service.accessToken().catch((e) => e);
        expect(error).toBeInstanceOf(PlayUnavailableError);
        expect(error.message).not.toContain('PRIVATE KEY');
        expect(error.message).not.toContain(privateKey.slice(40, 120));
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it('throws PlayUnavailableError for a malformed private key, without a raw crypto error', async () => {
      process.env[ENV_KEY] = serviceAccount({
        private_key:
          '-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----',
      });
      const error = await service.accessToken().catch((e) => e);
      expect(error).toBeInstanceOf(PlayUnavailableError);
      expect(error.message).not.toContain('not-a-key');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('isConfigured', () => {
    it('is true when the env var is present', () => {
      expect(service.isConfigured()).toBe(true);
    });

    it('is false when the env var is unset', () => {
      delete process.env[ENV_KEY];
      expect(service.isConfigured()).toBe(false);
    });

    it('is false when the env var is empty', () => {
      process.env[ENV_KEY] = '';
      expect(service.isConfigured()).toBe(false);
    });

    it('is true even when the content is garbage (says nothing about validity)', () => {
      process.env[ENV_KEY] = '{not json';
      expect(service.isConfigured()).toBe(true);
    });
  });
});
