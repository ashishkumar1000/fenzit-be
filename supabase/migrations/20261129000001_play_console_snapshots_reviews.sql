-- Epic 28: Play Console dashboard. Synced Google Play data lives here so the
-- staff pages never wait on Google. Service-role only: RLS on, no policies.

CREATE TABLE IF NOT EXISTS public.play_snapshots (
  kind          text PRIMARY KEY
                CHECK (kind IN ('tracks', 'listing', 'vitals', 'issues', 'anomalies', 'reviews')),
  payload       jsonb,
  fetched_at    timestamptz NOT NULL DEFAULT now(),
  last_error    text NULL CHECK (last_error IN ('permission', 'unavailable')),
  last_error_at timestamptz NULL
);

CREATE TABLE IF NOT EXISTS public.play_reviews (
  review_id          text PRIMARY KEY,
  author_name        text NULL,
  star_rating        smallint NOT NULL CHECK (star_rating BETWEEN 1 AND 5),
  text               text NOT NULL,
  language           text NULL,
  app_version_name   text NULL,
  app_version_code   integer NULL,
  device             text NULL,
  android_os_version integer NULL,
  thumbs_up          integer NOT NULL DEFAULT 0,
  review_updated_at  timestamptz NOT NULL,
  reply_text         text NULL,
  reply_updated_at   timestamptz NULL,
  first_seen_at      timestamptz NOT NULL DEFAULT now(),
  synced_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS play_reviews_updated_idx
  ON public.play_reviews (review_updated_at DESC, review_id DESC);
CREATE INDEX IF NOT EXISTS play_reviews_unreplied_idx
  ON public.play_reviews (review_updated_at DESC) WHERE reply_text IS NULL;

ALTER TABLE public.play_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.play_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.play_snapshots, public.play_reviews FROM anon, authenticated;

-- "Last changed by" on the settings cards (D8).
ALTER TABLE public.app_config
  ADD COLUMN IF NOT EXISTS updated_by uuid NULL
  REFERENCES public.users(id) ON DELETE SET NULL;
