import {
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ErrorCode } from '../common/enums/error-code.enum';

const logger = new Logger('InviteHelpers');

/**
 * How many times the invite may step over an employee code that turned out to
 * be taken (the counter is a starting point, never the truth). Each pass
 * advances the counter, so the loop always moves forward; the bound only
 * exists so a pathological counter can never spin a pool connection forever.
 */
export const INVITE_CODE_MINT_ATTEMPTS = 5;

/** The stored-procedure mint, in TypeScript: 'EMP-' || lpad(seq, max(3, len)). */
export function employeeCodeFor(seq: number): string {
  const digits = String(seq);
  return `EMP-${digits.padStart(Math.max(3, digits.length), '0')}`;
}

/** True when a Postgres error is a unique-violation on the named constraint. */
export function isUniqueViolation(err: unknown, constraint: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: string }).code === '23505' &&
    (err as { constraint?: string }).constraint === constraint
  );
}

/** Each skill id must be an active catalogue skill; anything else is a 400. */
export async function assertSkillsActive(
  tx: PoolClient,
  skillIds: string[],
): Promise<void> {
  const ids = [...new Set(skillIds)];
  if (ids.length === 0) return;
  let found: number;
  try {
    const res = await tx.query(
      'select id from public.skills where id = any($1::uuid[]) and is_active',
      [ids],
    );
    found = res.rowCount ?? 0;
  } catch (err: unknown) {
    logger.error('Failed to validate skill IDs:', {
      code: (err as { code?: string }).code,
    });
    throw new InternalServerErrorException({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'Failed to validate skill IDs',
    });
  }
  if (found !== ids.length) {
    throw new BadRequestException({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'One or more skill IDs are invalid',
    });
  }
}

/** Attach the invited person's skills inside the invite transaction. */
export async function attachInviteSkills(
  tx: PoolClient,
  personId: string,
  skillIds: string[],
): Promise<void> {
  if (skillIds.length === 0) return;
  await tx.query(
    `insert into public.user_skills (user_id, skill_id)
     select $1, s from unnest($2::uuid[]) as s
     on conflict do nothing`,
    [personId, skillIds],
  );
}
