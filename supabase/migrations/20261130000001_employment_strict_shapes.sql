-- Story 1 (employee bulk import): UAN and bank account shapes become DB rules.
-- Mirrors src/members/employment-rules.ts. Age is API-only (a CHECK cannot use
-- current_date). Prod had 0 violating rows of 476 on 2026-11-29; re-check
-- before applying.

alter table public.memberships
  add constraint memberships_uan_shape_check
    check (uan_number is null or uan_number ~ '^\d{12}$'),
  add constraint memberships_bank_account_shape_check
    check (bank_account_number is null or bank_account_number ~ '^\d{9,18}$');
