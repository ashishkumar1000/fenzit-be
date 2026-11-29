-- Employee import (plan 6 review P3): the batch keeps a SHA-256 of the commit
-- request, so the same idempotency key with different rows is refused (422
-- IDEMPOTENCY_KEY_REUSED) instead of replaying the old batch after the
-- interceptor's 24 h window, or in a parallel race. Pre-launch: no rows exist.
alter table public.employee_import_batches
  add column request_hash text not null
  constraint employee_import_batches_request_hash_check check (request_hash ~ '^[0-9a-f]{64}$');
