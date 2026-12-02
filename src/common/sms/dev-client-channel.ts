/**
 * The development-client SMS skip (spec-dev-client-sms-skip).
 *
 * A debug/metroDebug app build and the local Vite dev server mark their
 * requests with `X-Client-Channel: dev`. While the pre-release flag is on, the
 * API skips the SMS provider for exactly those requests: real SMS credit and
 * DLT quota are spent only on real logins. A release app and a built web
 * bundle send no header, and an absent header means production.
 *
 * It is a cost control, not a security boundary: any client can set the header
 * and the only effect is that its own SMS is not sent. The OTP session, its
 * rate-limit slot and the verification path are untouched, so the code stays
 * hashed on the server and the master code still works.
 *
 * The gate is `OTP_DEV_ECHO` — the same flag as the master code and the email
 * shortcut — so the go-live flip removes all three together. When it is unset,
 * dev builds send real SMS again; the durable answer at that point is a dev
 * backend, not a permanent bypass.
 */

/**
 * Request header a development client sends. Mirrors the literal in the
 * controllers. Header names are case-insensitive on the wire, so the app and
 * the web client send `X-Client-Channel`; Fastify and CORS both match it.
 */
export const CLIENT_CHANNEL_HEADER = 'x-client-channel';

/** The one value that marks a development client. Any other value is ignored. */
export const DEV_CLIENT_CHANNEL = 'dev';

/**
 * The pre-release flag, read from the environment directly: the unit-test
 * fixtures build services with a ConfigService stub that does not carry it.
 */
export function preReleaseDevEnabled(): boolean {
  return process.env['OTP_DEV_ECHO']?.trim() === 'true';
}

/**
 * True only for the exact `dev` value while the pre-release flag is on. Every
 * other state (absent header, flag off, unknown value, a stale header after
 * go-live) behaves exactly as today.
 */
export function shouldSkipSmsForDevClient(
  value: string | undefined | null,
): boolean {
  return preReleaseDevEnabled() && value?.trim() === DEV_CLIENT_CHANNEL;
}
