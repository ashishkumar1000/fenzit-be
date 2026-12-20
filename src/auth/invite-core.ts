import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ErrorCode } from '../common/enums/error-code.enum';
import { MembershipRole, Role } from '../common/enums/role.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { assertManagerAssignable } from '../common/members/manager-assignment';
import { resolveDefaultManager } from '../common/members/default-manager';
import { InviteMemberDto } from './dto/invite-member.dto';
import {
  assertSkillsActive,
  attachInviteSkills,
  employeeCodeFor,
  INVITE_CODE_MINT_ATTEMPTS,
  isUniqueViolation,
} from './invite-helpers';

const logger = new Logger('InviteCore');

export interface InviteInTxInput {
  caller: RequestUser;
  dto: InviteMemberDto;
  tenantId: string;
  role: MembershipRole;
  skillIds: string[];
  /** Q-3: the import lets a manager still on their invite be the manager. */
  allowInvitedManager?: boolean;
  /** P7: the import names the row's code; omitted = mint the next free one. */
  employeeCode?: string;
}

export interface InviteInTxResult {
  membershipUserId: string;
  employeeCode: string;
  wasReactivated: boolean;
}

/**
 * The whole invite as one step inside the caller's transaction: find or create
 * the person, refuse a person who already belongs to a company, create the
 * membership with its code, and attach the skills. Same locks, same errors as
 * the single invite always had. The caller owns the transaction.
 */
export async function inviteInTx(
  tx: PoolClient,
  input: InviteInTxInput,
): Promise<InviteInTxResult> {
  const {
    caller,
    dto,
    tenantId,
    role,
    skillIds,
    allowInvitedManager = false,
    employeeCode,
  } = input;
  // One invite per phone number at a time, across companies, then the
  // company lock — the exact xact-scoped locks the function held.
  await tx.query(
    `select pg_advisory_xact_lock(hashtext('invite:' || $1 || $2))`,
    [dto.countryCode, dto.phoneNumber],
  );
  await tx.query('select public.attendance_lock_tenant($1, true)', [tenantId]);

  // Caller check under the locks (the function re-checked after waiting for
  // them): a live, enabled person who manages this company — or staff.
  const callerRow = await tx.query<{
    platform_admin: boolean;
    disabled: boolean;
    is_company_admin: boolean;
  }>(
    `select u.platform_admin, u.disabled, exists (
       select 1 from public.memberships m
        where m.user_id = u.id and m.tenant_id = $2
          and m.status = 'active' and m.role = 'company_admin'
     ) as is_company_admin
       from public.users u
      where u.id = $1`,
    [caller.userId, tenantId],
  );
  const callerInfo = callerRow.rows[0];
  if (
    !callerInfo ||
    callerInfo.disabled ||
    (!callerInfo.platform_admin && !callerInfo.is_company_admin)
  ) {
    throw new ForbiddenException({
      error_code: ErrorCode.FORBIDDEN,
      message: 'You do not have permission to do that',
    });
  }

  // DTO validation refuses a blank name over HTTP; this guard keeps direct
  // callers (batch import, internal helpers) from writing one too.
  const name = dto.name.trim();
  if (name.length === 0) {
    throw new BadRequestException({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: "Please enter the employee's name.",
    });
  }

  // The company must exist (404) and the dial code must be one we serve.
  const tenant = await tx.query('select 1 from public.tenants where id = $1', [
    tenantId,
  ]);
  if (tenant.rowCount === 0) {
    throw new NotFoundException({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'Not found',
    });
  }
  const country = await tx.query(
    'select 1 from public.country_codes where dial_code = $1',
    [dto.countryCode],
  );
  if (country.rowCount === 0) {
    throw new BadRequestException({
      error_code: ErrorCode.VALIDATION_ERROR,
      message: 'Invalid country code',
    });
  }

  // Only active catalogue skills are assignable (story 4.2). Checked here,
  // under the locks, so a batch row re-checks at its own commit (plan 5 P4).
  await assertSkillsActive(tx, skillIds);

  // Find the person by phone — row-locked for the whole invite, which also
  // serializes against setupCompany (it takes the same users-row lock for
  // the caller), so the "one live membership per person" rule below can
  // never be raced past.
  const found = (
    await tx.query<{
      id: string;
      name: string | null;
      platform_admin: boolean;
      disabled: boolean;
    }>(
      `select id, name, platform_admin, disabled from public.users
        where country_code = $1 and phone_number = $2
        order by created_at
        limit 1
        for update`,
      [dto.countryCode, dto.phoneNumber],
    )
  ).rows[0];

  let personId: string;
  let personName: string | null;
  if (found) {
    if (found.platform_admin) {
      throw new BadRequestException({
        error_code: ErrorCode.PLATFORM_STAFF_NOT_MEMBER,
        message:
          'This number belongs to Fenzit staff and cannot join a company',
      });
    }
    if (found.disabled) {
      throw new ForbiddenException({
        error_code: ErrorCode.FORBIDDEN,
        message: 'You do not have permission to do that',
      });
    }
    const sameTeam = await tx.query(
      `select 1 from public.memberships
        where user_id = $1 and tenant_id = $2 and status <> 'removed'`,
      [found.id, tenantId],
    );
    if (sameTeam.rowCount !== 0) {
      throw new ConflictException({
        error_code: ErrorCode.ALREADY_IN_TEAM,
        message: 'This person is already in your company',
      });
    }
    const elsewhere = await tx.query(
      `select 1 from public.memberships
        where user_id = $1 and status <> 'removed'`,
      [found.id],
    );
    if (elsewhere.rowCount !== 0) {
      throw new ConflictException({
        error_code: ErrorCode.DUPLICATE_RESOURCE,
        message: 'This person already belongs to a company',
      });
    }
    personId = found.id;
    personName = found.name;
  } else {
    // The phone advisory lock above makes this insert unloseable: invites
    // are the only writers of person rows, and same-phone invites queue on
    // the lock. A users_phone_key violation here would mean an unknown
    // writer exists — that is a bug, so it gets the honest 500, not a
    // duplicate-phone 409 that blames the number.
    const created = await tx.query<{ id: string }>(
      `insert into public.users (name, country_code, phone_number)
       values ($1, $2, $3)
       returning id`,
      [name.length > 0 ? name : null, dto.countryCode, dto.phoneNumber],
    );
    personId = created.rows[0].id;
    personName = null;
  }
  // A person who joined with no name on record gets the invite's name; the
  // guard keeps it write-once (an existing name is never overwritten).
  if (personName === null && name.length > 0) {
    await tx.query(
      'update public.users set name = $2 where id = $1 and name is null',
      [personId, name],
    );
  }

  // "Reports to" is validated inside the invite transaction, under the same
  // company and phone locks, so a manager cannot change underneath it. The
  // guards are PATCH's, and apply to admins and viewers too (plan 28-20: every
  // non-owner member is tracked and carries a pointer).
  if (dto.managerId !== undefined) {
    await assertManagerAssignable(tx, tenantId, personId, dto.managerId, {
      allowInvited: allowInvitedManager,
    });
  }
  // No manager chosen is not "unassigned" (story 24-8): the invitee lands on
  // the company's default manager, which the lookup already proved active in
  // this transaction.
  const managerId =
    dto.managerId ?? (await resolveDefaultManager(tx, tenantId));

  // A previously removed member keeps their code and history: flip the old
  // membership back to invited instead of minting a new one.
  const removed = await tx.query<{ id: string }>(
    `select id from public.memberships
      where user_id = $1 and tenant_id = $2 and status = 'removed'
      for update`,
    [personId, tenantId],
  );
  const oldMembership = removed.rows[0];
  if (oldMembership) {
    const reactivated = await tx.query<{ employee_code: string }>(
      `update public.memberships
          set status = 'invited', role = $2, invited_by = $3, manager_id = $4,
              exit_date = null
        where id = $1 and status = 'removed'
        returning employee_code`,
      [oldMembership.id, role, caller.userId, managerId],
    );
    await attachInviteSkills(tx, personId, skillIds);
    return {
      membershipUserId: personId,
      employeeCode: reactivated.rows[0].employee_code,
      wasReactivated: true,
    };
  }

  if (employeeCode !== undefined) {
    // An import row names its own code (P7): no counter bump, no gap. A taken
    // code raises the unique violation to the caller, which maps it.
    const named = await tx.query<{ employee_code: string }>(
      `insert into public.memberships (user_id, tenant_id, role, status, employee_code, invited_by, manager_id)
       values ($1, $2, $3, 'invited', $4, $5, $6)
       returning employee_code`,
      [personId, tenantId, role, employeeCode, caller.userId, managerId],
    );
    // A named EMP-NNN code moves the counter past it, so the next minted
    // code does not walk into a run of imported codes and run out of tries.
    const seq = /^EMP-(\d{1,9})$/.exec(employeeCode);
    if (seq) {
      await tx.query(
        `insert into public.employee_sequences (tenant_id, last_seq)
         values ($1, $2)
         on conflict (tenant_id)
         do update set last_seq = greatest(public.employee_sequences.last_seq, excluded.last_seq)`,
        [tenantId, Number(seq[1])],
      );
    }
    await attachInviteSkills(tx, personId, skillIds);
    return {
      membershipUserId: personId,
      employeeCode: named.rows[0].employee_code,
      wasReactivated: false,
    };
  }

  // Mint the next FREE employee code: the counter is a starting point, never
  // the truth. Codes can be hand-set by the owner (the employment save does
  // not hold the invite locks), so the counter can sit below codes already
  // in use — each pass bumps the counter and checks this company's
  // memberships, stepping over taken codes instead of crashing on them
  // (this exact crash was the 2026-11-25 incident). The counter upsert
  // row-locks per tenant, so concurrent invites stay serial.
  for (let attempt = 0; attempt < INVITE_CODE_MINT_ATTEMPTS; attempt++) {
    const bump = await tx.query<{ last_seq: number }>(
      `insert into public.employee_sequences (tenant_id, last_seq)
       values ($1, 1)
       on conflict (tenant_id)
       do update set last_seq = public.employee_sequences.last_seq + 1
       returning last_seq`,
      [tenantId],
    );
    const code = employeeCodeFor(bump.rows[0].last_seq);
    const taken = await tx.query(
      `select 1 from public.memberships
        where tenant_id = $1 and employee_code = $2`,
      [tenantId, code],
    );
    if (taken.rowCount !== 0) continue;

    // Each attempt runs inside a savepoint: a failed insert aborts the whole
    // transaction on Postgres, so "catch and keep going" only works if the
    // attempt's damage is rolled back to the savepoint first — the 25P02
    // ("current transaction is aborted") on the next bump is otherwise
    // unavoidable. The PL/pgSQL exception block this replaces provided that
    // isolation for free.
    await tx.query('savepoint invite_code_mint');
    try {
      const membership = await tx.query<{ employee_code: string }>(
        `insert into public.memberships (user_id, tenant_id, role, status, employee_code, invited_by, manager_id)
         values ($1, $2, $3, 'invited', $4, $5, $6)
         returning employee_code`,
        [personId, tenantId, role, code, caller.userId, managerId],
      );
      await tx.query('release savepoint invite_code_mint');
      await attachInviteSkills(tx, personId, skillIds);
      return {
        membershipUserId: personId,
        employeeCode: membership.rows[0].employee_code,
        wasReactivated: false,
      };
    } catch (err) {
      if (isUniqueViolation(err, 'memberships_tenant_employee_code_key')) {
        // A hand-set code grabbed ours between the check and the insert —
        // undo the aborted attempt and step over it to the next code.
        await tx.query('rollback to savepoint invite_code_mint');
        continue;
      }
      throw err;
    }
  }
  logger.error(
    'inviteMember could not mint a free employee code after retries',
    { tenantId },
  );
  throw new InternalServerErrorException({
    error_code: ErrorCode.INTERNAL_SERVER_ERROR,
    message: 'Failed to create invite',
  });
}
