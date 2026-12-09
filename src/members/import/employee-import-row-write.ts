import { Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { inviteInTx } from '../../auth/invite-core';
import { InviteMemberDto } from '../../auth/dto/invite-member.dto';
import { EnrolmentsService } from '../../attendance/enrolments.service';
import { SetEnrolmentDto } from '../../attendance/dto/enrolment.dto';
import { insertAuditRows } from '../../common/members/audit-rows';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import { UpdateEmploymentDto } from '../dto/update-employment.dto';
import {
  buildEmploymentUpdate,
  EMPLOYMENT_SELECT_PG,
  writeEmploymentInTx,
  type EmploymentRow,
} from '../employment-write';
import type { CleanRow } from './employee-import.row-rules';

const logger = new Logger('EmployeeImport');

export interface RowWriteInput {
  caller: RequestUser;
  tenantId: string;
  row: CleanRow;
  /** The manager's user id, or null for the company default (or an admin). */
  managerUserId: string | null;
  /** The company's "today" (IST): the employment rules judge against it. */
  today: string;
}

export interface RowWriteResult {
  userId: string;
  wasReactivated: boolean;
}

/**
 * One row's writes, inside the caller's transaction: invite (same rules as the
 * single invite), employment fields, office enrolment. The caller commits, so
 * a failure anywhere leaves no person, membership or enrolment behind.
 */
export async function writeImportRowInTx(
  tx: PoolClient,
  enrolments: EnrolmentsService,
  input: RowWriteInput,
): Promise<RowWriteResult> {
  const c = input.row;
  if (c.mobile === null) {
    throw new Error('Import row without a mobile reached the commit');
  }
  const invite = await inviteInTx(tx, {
    caller: input.caller,
    dto: Object.assign(new InviteMemberDto(), {
      countryCode: '+91',
      phoneNumber: c.mobile,
      name: c.fullName,
      managerId: input.managerUserId ?? undefined,
    }),
    tenantId: input.tenantId,
    role: c.role,
    skillIds: c.skillIds,
    allowInvitedManager: true,
    employeeCode: c.employeeCode ?? undefined,
  });
  const userId = invite.membershipUserId;
  await insertAuditRows(tx, logger, {
    actorUserId: input.caller.userId,
    tenantId: input.tenantId,
    action: 'member.invite',
    targetUserIds: [userId],
    details: {
      role: c.role,
      reactivated: invite.wasReactivated,
      employee_code: invite.employeeCode,
      source: 'import',
    },
  });
  await writeEmploymentFields(tx, input, userId);
  if (c.officeId !== null) {
    await enrolments.enrolInTx(
      tx,
      input.tenantId,
      userId,
      Object.assign(new SetEnrolmentDto(), {
        officeId: c.officeId,
        // Q-8: a future joining date starts the enrolment; the service clamps a past one to today.
        startDate: c.joinDate ?? undefined,
      }),
    );
  }
  return { userId, wasReactivated: invite.wasReactivated };
}

/** Column-for-DTO key pairs for the employment fields the file can carry. */
const EMPLOYMENT_FIELDS: Array<[keyof CleanRow, keyof UpdateEmploymentDto]> = [
  ['pan', 'pan'],
  ['fathersName', 'fatherName'],
  ['mothersName', 'motherName'],
  ['spousesName', 'spouseName'],
  ['pfAccount', 'pfAccountNumber'],
  ['uan', 'uanNumber'],
  ['esiNumber', 'esiNumber'],
  ['designation', 'designation'],
  ['department', 'department'],
  ['bankAccount', 'bankAccountNumber'],
  ['ifsc', 'ifscCode'],
  ['bankName', 'bankName'],
  ['dateOfBirth', 'dateOfBirth'],
  ['joinDate', 'joinDate'],
];

async function writeEmploymentFields(
  tx: PoolClient,
  input: RowWriteInput,
  userId: string,
): Promise<void> {
  const dto: Record<string, string> = {};
  for (const [from, to] of EMPLOYMENT_FIELDS) {
    const value = input.row[from];
    if (typeof value === 'string') dto[to] = value;
  }
  if (Object.keys(dto).length === 0) return;
  const current = await tx.query<EmploymentRow>(
    `select ${EMPLOYMENT_SELECT_PG} from public.memberships
      where user_id = $1 and tenant_id = $2`,
    [userId, input.tenantId],
  );
  const update = buildEmploymentUpdate(
    current.rows[0],
    Object.assign(new UpdateEmploymentDto(), dto),
    input.today,
  );
  if (update.changedFields.length === 0) return;
  await writeEmploymentInTx(tx, input.tenantId, userId, update);
  await insertAuditRows(tx, logger, {
    actorUserId: input.caller.userId,
    tenantId: input.tenantId,
    action: 'member.employment_update',
    targetUserIds: [userId],
    details: { changed_fields: update.changedFields, source: 'import' },
  });
}
