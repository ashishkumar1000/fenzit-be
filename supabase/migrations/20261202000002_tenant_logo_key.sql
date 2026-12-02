-- Organisation logo (SPEC-web-profile-and-org-logo, CAP-6)
--
-- One optional object key per company, under the same R2 bucket the app
-- already uses for job attachments and avatars. The CHECK mirrors
-- users_avatar_key_check: a key is either absent or a uuid-scoped file with
-- a jpg/png extension, so a malformed or cross-tenant key can never be
-- stored even if a future writer forgets the service guard.
--
-- Additive and safe: existing rows get null, which renders the Fenzit mark.

alter table public.tenants
  add column if not exists logo_key text;

alter table public.tenants
  add constraint tenants_logo_key_check
  check (
    logo_key is null
    or logo_key ~ '^logos/[0-9a-f-]{36}/[0-9a-f-]{36}\.(jpg|png)$'
  );
