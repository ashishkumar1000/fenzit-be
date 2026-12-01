-- 180-day owner trial (owner decision, 2026-12-01).
--
-- 1. tenants.trial_ends_at: the end of the free trial window. The trial is
--    live while this instant is in the future AND the company's access has not
--    expired (validity_until). GET /users/me reads it to show the Trial Plan
--    banner and the one-time welcome.
-- 2. tenants.trial_welcome_seen_at: when the owner was shown the welcome.
--    Set once by POST /users/me/trial-welcome-seen; NULL means never shown.
--    It survives reinstall and multiple devices because it lives here.
-- 3. Every existing company is reset to at least 180 days from now (owner
--    decision: existing companies too), never shortened. trial_welcome_seen_at
--    stays NULL, so each current owner sees the welcome once.
--
-- Plain columns only: the application writes both, no triggers or functions.

ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS trial_welcome_seen_at timestamptz NULL;

COMMENT ON COLUMN public.tenants.trial_ends_at IS
  'End of the free trial window (UTC). Trial is live while now() < trial_ends_at and the subscription is active.';

COMMENT ON COLUMN public.tenants.trial_welcome_seen_at IS
  'When the owner was shown the one-time trial welcome (UTC). NULL means not shown yet.';

-- The original column comment still said 90 days; the rule is 180 now.
COMMENT ON COLUMN public.tenants.validity_until IS
  'End of the company subscription (UTC). Set by the application on every new company (180-day trial).';

-- Every company gets at least 180 days from now, never less. Only rows with
-- no trial window yet are touched, so replaying this migration is a no-op and
-- never moves a date that is already set.
UPDATE public.tenants
   SET validity_until = GREATEST(COALESCE(validity_until, now()), now() + interval '180 days'),
       trial_ends_at  = now() + interval '180 days',
       updated_at     = now()
 WHERE trial_ends_at IS NULL;
