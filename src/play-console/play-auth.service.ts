import { createSign } from 'crypto';
import { Injectable } from '@nestjs/common';
import { playRequest, PlayUnavailableError } from './play-http';

const ENV_KEY = 'GOOGLE_CONSOLE_CREDENTIALS';
const TOKEN_URI = 'https://oauth2.googleapis.com/token';
const SCOPES = [
  'https://www.googleapis.com/auth/androidpublisher',
  'https://www.googleapis.com/auth/playdeveloperreporting',
].join(' ');
const TOKEN_LIFETIME_S = 3600; // the longest Google accepts
const REFRESH_MARGIN_MS = 60_000;

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri: string;
}

const b64url = (input: string | Buffer) =>
  Buffer.from(input).toString('base64url');

/**
 * Access tokens for the dashboard's own Play service account
 * (GOOGLE_CONSOLE_CREDENTIALS). Never the CI account: a second SA keeps our
 * edits from invalidating a CI upload's edit. Hand-signed RS256 JWT, so no
 * Google SDK dependency. Tokens are reused until a minute before expiry.
 */
@Injectable()
export class PlayAuthService {
  private cached: { token: string; expiresAtMs: number } | null = null;

  async accessToken(): Promise<string> {
    if (
      this.cached &&
      Date.now() < this.cached.expiresAtMs - REFRESH_MARGIN_MS
    ) {
      return this.cached.token;
    }
    const sa = this.loadServiceAccount();
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(
      JSON.stringify({
        iss: sa.client_email,
        scope: SCOPES,
        aud: sa.token_uri,
        iat: now,
        exp: now + TOKEN_LIFETIME_S,
      }),
    )}`;
    let signature: string;
    try {
      signature = createSign('RSA-SHA256')
        .update(unsigned)
        .sign(sa.private_key, 'base64url');
    } catch {
      // A malformed key must not surface as a raw crypto error.
      throw new PlayUnavailableError(`${ENV_KEY} key cannot sign`);
    }
    const body = await playRequest<{
      access_token?: string;
      expires_in?: number;
    }>(sa.token_uri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`,
      }),
    });
    if (!body?.access_token) {
      throw new PlayUnavailableError('Google sign-in returned no access token');
    }
    const lifetimeS =
      typeof body.expires_in === 'number' ? body.expires_in : TOKEN_LIFETIME_S;
    this.cached = {
      token: body.access_token,
      expiresAtMs: Date.now() + lifetimeS * 1000,
    };
    return body.access_token;
  }

  /** Drops the cached token, e.g. after Google said 401 (key revoked or rotated). */
  forgetToken(): void {
    this.cached = null;
  }

  /** True when the credentials env var is present (says nothing about validity). */
  isConfigured(): boolean {
    return Boolean(process.env[ENV_KEY]);
  }

  private loadServiceAccount(): ServiceAccount {
    const raw = process.env[ENV_KEY];
    if (!raw) throw new PlayUnavailableError(`${ENV_KEY} is not set`);
    try {
      const sa = JSON.parse(raw) as Partial<ServiceAccount>;
      if (!sa.client_email || !sa.private_key || !sa.token_uri) {
        throw new Error('missing field');
      }
      // The signed JWT must only ever reach Google's own token endpoint.
      if (sa.token_uri !== TOKEN_URI) {
        throw new PlayUnavailableError(`${ENV_KEY} token_uri is not Google's`);
      }
      return sa as ServiceAccount;
    } catch (error) {
      // Our own specific reason (e.g. token_uri) passes through unchanged.
      if (error instanceof PlayUnavailableError) throw error;
      // Never include the key material in the error or the log.
      throw new PlayUnavailableError(`${ENV_KEY} is not valid`);
    }
  }
}
