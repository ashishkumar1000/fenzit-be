import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PoolClient } from 'pg';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import { MembershipRole, Role } from '../common/enums/role.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import {
  CompanyMember,
  findCompanyMember,
  listCompanyMembers,
} from '../common/members/company-members';
import {
  MemberHierarchy,
  emptyHierarchy,
  readMemberHierarchy,
} from '../common/members/hierarchy';
import { assertManagerAssignable } from '../common/members/manager-assignment';
import { defaultPointerFor, nextManagerForReports } from './manager-pointer';
import { assertMayChangeMember } from './authority-set';
import { assertMayEditPay, canEditPayFlags } from './write-guard';
import { insertAuditRows } from '../common/members/audit-rows';
import {
  approvalRequesters,
  assertAnotherActiveAdmin,
  assertCompanyExists,
  assertMayManageCompany,
  captureApprovalSnapshots,
  emitApprovalChanges,
  removeInTx,
} from './member-remove';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { memberRpcException } from '../common/members/member-rpc-error';
import { ownerProtectedException } from '../common/members/owner-guard';
import {
  avatarUrlFor,
  presignAvatarUrls,
} from '../common/members/member-avatars';
import { StorageService } from '../storage/storage.service';
import { MembersPageQueryDto } from './dto/members-page-query.dto';
import { UpdateEmploymentDto } from './dto/update-employment.dto';
import { istTodayIso } from '../reports/registry/report-params.util';
import { EmploymentView } from './dto/employment-view.dto';
import {
  EmploymentRow,
  buildEmploymentUpdate,
  duplicateCodeConflict,
  readEmploymentInTx,
  writeEmploymentInTx,
} from './employment-write';

/**
 * Membership roles arrive from Postgres as plain text; pin the enum value as a
 * string once so text comparisons stay type-clean.
 */
const ADMIN_ROLE: string = Role.COMPANY_ADMIN;

/** A person of the company as the members list serves them: no raw storage key. */
export type MemberView = Omit<CompanyMember, 'avatarKey'> &
  MemberHierarchy & {
    /** Short-lived link to the person's photo, or null when none is set. */
    avatarUrl: string | null;
    /** Plan 28-20 §6: the caller may change this person's pay (BE authority rule). */
    canEditPay: boolean;
  };

/** The whole-company counters the console's stat tiles show. They count the
 *  team before any filter, so tiles stay stable while the table narrows. */
export interface MembersStats {
  total: number;
  active: number;
  invited: number;
  /** Members parked by the owner (status `deactivated`). */
  deactivated: number;
  /** Active employees whose jobs wait for the owner's approval first. */
  needsApproval: number;
  /** Per-role counts for the role dropdown's option rows. */
  byRole: {
    all: number;
    company_admin: number;
    employee: number;
    viewer: number;
  };
  /** Per job-setting counts for that dropdown: cannot create, creates
   *  freely, creates but the owner approves first. */
  byJobSetting: {
    all: number;
    off: number;
    createOnly: number;
    approval: number;
  };
}

/** One page of the team list, the shape GET /members/page answers with. */
export interface MembersPage {
  data: MemberView[];
  /** How many rows the current filters keep, across all pages. */
  total: number;
  page: number;
  pageSize: number;
  pages: number;
  stats: MembersStats;
}

/** Newest join first by default; the mockup's "Joined (Newest)". */
function byJoinedAsc(a: CompanyMember, b: CompanyMember): number {
  return a.createdAt.localeCompare(b.createdAt);
}

/** Names sort with nulls last, the way a person expects an incomplete record. */
function byNameAz(a: CompanyMember, b: CompanyMember): number {
  const an = a.name ?? '￿';
  const bn = b.name ?? '￿';
  return an.localeCompare(bn);
}

/** Employee codes are a fixed-width sequence, so plain byte order sorts them
 *  the way a person reads the list: EMP-001 before EMP-002. */
function byCode(a: CompanyMember, b: CompanyMember): number {
  return a.employeeCode.localeCompare(b.employeeCode);
}

export interface AuditLogEntry {
  id: string;
  createdAt: string;
  actorUserId: string;
  actorIsPlatformAdmin: boolean;
  tenantId: string | null;
  action: string;
  targetUserId: string | null;
  details: Record<string, unknown>;
}

function toEmploymentView(row: EmploymentRow): EmploymentView {
  return {
    userId: row.user_id,
    employeeCode: row.employee_code,
    joinDate: row.join_date,
    exitDate: row.exit_date,
    pan: row.pan,
    dateOfBirth: row.date_of_birth,
    fatherName: row.father_name,
    motherName: row.mother_name,
    spouseName: row.spouse_name,
    pfAccountNumber: row.pf_account_number,
    uanNumber: row.uan_number,
    esiNumber: row.esi_number,
    designation: row.designation,
    department: row.department,
    bankAccountNumber: row.bank_account_number,
    ifscCode: row.ifsc_code,
    bankName: row.bank_name,
  };
}

const DEFAULT_AUDIT_LIMIT = 50;

/**
 * People of a company and who changed what. The rules (no self change, a
 * company always keeps an admin, every change audited in the same step) live
 * in the database functions, so a bug here cannot bypass them; this service
 * only checks the caller's permission (the guard) and maps errors.
 */
@Injectable()
export class MembersService {
  private readonly logger = new Logger(MembersService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly storageService: StorageService,
    private readonly pgPool: PgPoolFactory,
  ) {}

  /** `canEditPay` per member, by the same authority rule the pay writes enforce. */
  private payFlags(
    caller: RequestUser,
    members: Array<{ userId: string }>,
  ): Promise<Map<string, boolean>> {
    return canEditPayFlags(
      this.supabaseFactory.createAdmin(),
      caller.tenantId as string,
      { userId: caller.userId, platformAdmin: caller.platformAdmin },
      members.map((m) => m.userId),
    );
  }

  async list(caller: RequestUser): Promise<MemberView[]> {
    try {
      const tenantId = caller.tenantId as string;
      const members = await listCompanyMembers(
        this.supabaseFactory.createAdmin(),
        tenantId,
        { includeRemoved: false },
      );
      const hierarchy = await this.readHierarchy(
        tenantId,
        members.map((m) => m.userId),
      );
      const avatarUrls = await presignAvatarUrls(
        this.storageService,
        members.map((m) => m.avatarKey),
      );
      const payFlags = await this.payFlags(caller, members);
      return members.map(({ avatarKey, ...member }) => ({
        ...member,
        ...(hierarchy.get(member.userId) ?? emptyHierarchy()),
        avatarUrl: avatarUrlFor(avatarUrls, avatarKey),
        canEditPay: payFlags.get(member.userId) ?? false,
      }));
    } catch (error) {
      this.logger.error('Failed to list members:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to list members',
      });
    }
  }

  /**
   * The console's paged team list. Reads the company's members once with the
   * plain members query (no database function), then filters, sorts and
   * pages in the service, so the contract stays in one file and no new SQL
   * surface exists. Stats always describe the whole team, so the tiles do not
   * move when a filter is on.
   */
  async listPaged(
    caller: RequestUser,
    query: MembersPageQueryDto,
  ): Promise<MembersPage> {
    try {
      const all = await listCompanyMembers(
        this.supabaseFactory.createAdmin(),
        caller.tenantId as string,
        { includeRemoved: false },
      );

      /** The member's job-setting bucket, in the query-param's vocabulary. */
      const jobSplit = (
        m: CompanyMember,
      ): 'off' | 'create_only' | 'approval' => {
        if (!m.canCreateJobs) return 'off';
        return m.jobApprovalRequired ? 'approval' : 'create_only';
      };
      const stats = {
        total: all.length,
        active: all.filter((m) => m.status === 'active').length,
        invited: all.filter((m) => m.status === 'invited').length,
        deactivated: all.filter((m) => m.status === 'deactivated').length,
        needsApproval: all.filter(
          (m) =>
            m.status === 'active' && m.canCreateJobs && m.jobApprovalRequired,
        ).length,
        byRole: {
          all: all.length,
          company_admin: all.filter((m) => m.role === Role.COMPANY_ADMIN)
            .length,
          employee: all.filter((m) => m.role === Role.EMPLOYEE).length,
          viewer: all.filter((m) => m.role === Role.VIEWER).length,
        },
        byJobSetting: {
          all: all.length,
          off: all.filter((m) => jobSplit(m) === 'off').length,
          createOnly: all.filter((m) => jobSplit(m) === 'create_only').length,
          approval: all.filter((m) => jobSplit(m) === 'approval').length,
        },
      };

      let rows = all;
      if (query.status !== undefined && query.status !== 'all') {
        rows = rows.filter((m) => m.status === query.status);
      }
      if (query.role !== undefined && query.role !== 'all') {
        rows = rows.filter((m) => m.role === query.role);
      }
      if (query.jobSetting !== undefined && query.jobSetting !== 'all') {
        rows = rows.filter((m) => jobSplit(m) === query.jobSetting);
      }
      if (query.search !== undefined && query.search !== '') {
        const needle = query.search.trim().toLowerCase();
        const digits = needle.replace(/\D/g, '');
        rows = rows.filter((m) => {
          if ((m.name ?? '').toLowerCase().includes(needle)) return true;
          if (m.employeeCode.toLowerCase().includes(needle)) return true;
          return digits !== '' && m.phoneNumber.includes(digits);
        });
      }
      switch (query.sort ?? 'joined_new') {
        case 'joined_old':
          rows = [...rows].sort(byJoinedAsc);
          break;
        case 'name_az':
          rows = [...rows].sort(byNameAz);
          break;
        case 'name_za':
          rows = [...rows].sort((a, b) => -byNameAz(a, b));
          break;
        case 'code_az':
          rows = [...rows].sort(byCode);
          break;
        case 'code_za':
          rows = [...rows].sort((a, b) => -byCode(a, b));
          break;
        default:
          rows = [...rows].sort((a, b) => -byJoinedAsc(a, b));
      }

      const total = rows.length;
      const page = query.page ?? 1;
      const pageSize = query.pageSize ?? 10;
      const pages = Math.max(1, Math.ceil(total / pageSize));
      const safePage = Math.min(page, pages);
      const slice = rows.slice((safePage - 1) * pageSize, safePage * pageSize);

      // Only the returned page needs a signed photo link and its hierarchy.
      const hierarchy = await this.readHierarchy(
        caller.tenantId as string,
        slice.map((m) => m.userId),
      );
      const avatarUrls = await presignAvatarUrls(
        this.storageService,
        slice.map((m) => m.avatarKey),
      );
      const payFlags = await this.payFlags(caller, slice);
      const data: MemberView[] = slice.map(({ avatarKey, ...member }) => ({
        ...member,
        ...(hierarchy.get(member.userId) ?? emptyHierarchy()),
        avatarUrl: avatarUrlFor(avatarUrls, avatarKey),
        canEditPay: payFlags.get(member.userId) ?? false,
      }));

      return { data, total, page: safePage, pageSize, pages, stats };
    } catch (error) {
      this.logger.error('Failed to list the paged members:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to list members',
      });
    }
  }

  /**
   * One member of the company, as the list serves them (plus skills). The
   * statutory fields deliberately stay behind GET /members/:userId/employment
   * — the 23-1 privacy invariant keeps PAN/DOB/PF/UAN/bank off every other
   * member surface. A removed member answers 404: the lists hide them, and
   * the profile is a list sibling.
   */
  async getMember(
    caller: RequestUser,
    memberUserId: string,
  ): Promise<MemberView> {
    if (!caller.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message:
          'Please finish setting up your company before managing employees.',
      });
    }
    try {
      const member = await findCompanyMember(
        this.supabaseFactory.createAdmin(),
        caller.tenantId,
        memberUserId,
        { withSkills: true },
      );
      if (!member) {
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'The person is not a member of this company',
        });
      }
      const avatarUrls = await presignAvatarUrls(this.storageService, [
        member.avatarKey,
      ]);
      const hierarchy = await this.readHierarchy(caller.tenantId, [
        member.userId,
      ]);
      const payFlags = await this.payFlags(caller, [member]);
      const { avatarKey, ...rest } = member;
      return {
        ...rest,
        ...(hierarchy.get(member.userId) ?? emptyHierarchy()),
        avatarUrl: avatarUrlFor(avatarUrls, avatarKey),
        canEditPay: payFlags.get(member.userId) ?? false,
      };
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      this.logger.error('Failed to read the member:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to read the member',
      });
    }
  }

  /**
   * The owner parks or reinstates a member (employee profile story). The
   * rules mirror the role-change and remove functions: never yourself, an
   * active company always keeps an admin, a move only leaves the state it
   * names. Those rules hold together inside ONE pg transaction under the
   * exclusive tenant lock (the same lock space the member functions use), so
   * two concurrent deactivations cannot both pass the last-admin count.
   */
  async setActive(
    caller: RequestUser,
    memberUserId: string,
    active: boolean,
  ): Promise<{ userId: string; status: string; employeeCode: string }> {
    if (!caller.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message:
          'Please finish setting up your company before managing employees.',
      });
    }
    if (caller.userId === memberUserId) {
      if (caller.isOwner) throw ownerProtectedException();
      throw new ForbiddenException({
        error_code: ErrorCode.MEMBERSHIP_SELF,
        message: 'You cannot change your own access — ask another admin',
      });
    }
    const tenantId = caller.tenantId;
    const expectedFrom = active ? 'deactivated' : 'active';
    const newStatus = active ? 'active' : 'deactivated';

    const outcome = await this.pgPool.withTransaction(async (tx) => {
      // Exclusive tenant lock: serialized against the member functions'
      // role-change/remove, which count admins under the same lock.
      await tx.query('select public.attendance_lock_tenant($1, true)', [
        tenantId,
      ]);
      const member = await tx.query<{
        status: string;
        role: string;
        employee_code: string;
        manager_id: string | null;
        is_owner: boolean;
      }>(
        `select status, role, employee_code, manager_id, is_owner from public.memberships
          where user_id = $1 and tenant_id = $2 for update`,
        [memberUserId, tenantId],
      );
      const row = member.rows[0];
      if (!row) {
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'The person is not a member of this company',
        });
      }
      // Story 28-2: the owner is never deactivated.
      if (!active && row.is_owner) throw ownerProtectedException();
      if (row.status !== expectedFrom) {
        throw new ConflictException({
          error_code: ErrorCode.MEMBERSHIP_STATE,
          message: active
            ? 'Only a deactivated member can be reinstated'
            : 'Only an active member can be deactivated',
        });
      }
      if (!active && row.role === ADMIN_ROLE) {
        const others = await tx.query<{ n: number }>(
          `select count(*)::int as n from public.memberships m
             join public.users u on u.id = m.user_id
            where m.tenant_id = $1 and m.role = 'company_admin'
              and m.status = 'active' and m.user_id <> $2 and not u.disabled`,
          [tenantId, memberUserId],
        );
        if ((others.rows[0]?.n ?? 0) === 0) {
          throw new ConflictException({
            error_code: ErrorCode.LAST_ADMIN,
            message: 'The company must keep at least one active admin',
          });
        }
      }
      // A manager who leaves leaves nobody behind (story 24-8): their direct
      // reports move to the leaver's own manager while that person still
      // serves, otherwise to the company's default manager (never inside the
      // leaver's branch, probed against a loop).
      const nextManager = active
        ? null
        : await nextManagerForReports(
            tx,
            tenantId,
            memberUserId,
            row.manager_id,
          );
      // Decision G: deactivate/reinstate of an admin/viewer, and anything that
      // moves another admin/viewer's first-admin-above, needs the authority set.
      await assertMayChangeMember(
        tx,
        tenantId,
        caller,
        memberUserId,
        (tree) => {
          const leaver = tree.get(memberUserId.toLowerCase());
          if (leaver) leaver.status = newStatus;
          if (!active) {
            for (const m of tree.values()) {
              if (m.managerId === memberUserId && m.status !== 'removed') {
                m.managerId = nextManager;
              }
            }
          }
        },
      );
      // Capture the requesters BEFORE the write: a removal re-parents the
      // reports, so the post-write subtree no longer contains them.
      const requesterIds = await approvalRequesters(
        tx,
        tenantId,
        memberUserId,
        row.role === ADMIN_ROLE,
      );
      const { approval: approvalBefore, jobs: jobBefore } =
        await captureApprovalSnapshots(tx, tenantId, requesterIds);
      const updated = await tx.query<{ status: string }>(
        `update public.memberships set status = $1, updated_at = now()
          where user_id = $2 and tenant_id = $3 and status = $4
          returning status`,
        [newStatus, memberUserId, tenantId, expectedFrom],
      );
      if (updated.rowCount !== 1) {
        // The guarded write is the race backstop; under the exclusive lock it
        // should never miss — treat a miss as the conflict it would be.
        throw new ConflictException({
          error_code: ErrorCode.MEMBERSHIP_STATE,
          message: 'The member changed since it was read — reload and retry',
        });
      }
      // A manager who leaves leaves nobody behind (story 24-8): their direct
      // reports move to the leaver's own manager while that person still
      // serves, otherwise to the company's default manager. The subtree's
      // pending requests were captured above, so the re-resolve covers them.
      if (!active) {
        const reports = await tx.query<{ user_id: string }>(
          `update public.memberships
              set manager_id = $3, updated_at = now()
            where tenant_id = $1 and manager_id = $2 and status <> 'removed'
            returning user_id`,
          [tenantId, memberUserId, nextManager],
        );
        if (reports.rowCount !== null && reports.rowCount > 0) {
          await insertAuditRows(tx, this.logger, {
            actorUserId: caller.userId,
            tenantId,
            action: 'member.reparent',
            targetUserIds: reports.rows.map((report) => report.user_id),
            details: {
              old_manager_id: memberUserId,
              new_manager_id: nextManager,
              deactivated_manager_id: memberUserId,
            },
          });
        }
      }
      await emitApprovalChanges(
        tx,
        tenantId,
        requesterIds,
        approvalBefore,
        jobBefore,
        caller.userId,
      );
      return { employeeCode: row.employee_code };
    });

    // Audit after the commit, the employment-save way: what happened, never
    // the values behind it; a failed audit entry does not undo the write.
    try {
      const auditCall = (await this.supabaseFactory
        .createAdmin()
        .rpc('write_audit_row', {
          p_actor: caller.userId,
          p_action: active ? 'member.reinstated' : 'member.deactivated',
          p_tenant_id: tenantId,
          p_target_user: memberUserId,
          p_details: { employee_code: outcome.employeeCode },
        })) as { error: { code?: string; message?: string } | null };
      if (auditCall.error) {
        this.logger.error('Failed to write the member audit entry:', {
          error: auditCall.error,
        });
      }
    } catch (auditError: unknown) {
      this.logger.error('Failed to write the member audit entry:', {
        error: auditError,
      });
    }

    return {
      userId: memberUserId,
      status: newStatus,
      employeeCode: outcome.employeeCode,
    };
  }

  async changeRole(
    caller: RequestUser,
    memberUserId: string,
    newRole: MembershipRole,
  ): Promise<{ userId: string; oldRole: string; newRole: string }> {
    if (!caller.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message:
          'Please finish setting up your company before managing employees.',
      });
    }
    if (caller.userId === memberUserId) {
      if (caller.isOwner) throw ownerProtectedException();
      throw new ForbiddenException({
        error_code: ErrorCode.FORBIDDEN,
        message: 'You cannot change your own role',
      });
    }
    const tenantId = caller.tenantId;
    const nextRole: string = newRole;

    return this.pgPool.withTransaction(async (tx) => {
      // The former change_member_role function, now a transaction: the caller
      // is checked before the wait and again after it, under the same
      // exclusive tenant lock as every other membership mutation.
      await assertMayManageCompany(tx, caller, tenantId);
      await assertCompanyExists(tx, tenantId);
      await tx.query('select public.attendance_lock_tenant($1, true)', [
        tenantId,
      ]);
      await assertMayManageCompany(tx, caller, tenantId);

      const memberRes = await tx.query<{
        id: string;
        role: string;
        status: string;
        manager_id: string | null;
        is_owner: boolean;
      }>(
        `select id, role, status, manager_id, is_owner from public.memberships
          where user_id = $1 and tenant_id = $2 and status <> 'removed'
          for update`,
        [memberUserId, tenantId],
      );
      const member = memberRes.rows[0];
      if (!member) {
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'The person is not a member of this company',
        });
      }

      // Story 28-2: the owner's role never changes, not even to the same role.
      if (member.is_owner) throw ownerProtectedException();

      // A same-role call is a no-op: no write, no audit row.
      if (member.role === nextRole) {
        return { userId: memberUserId, oldRole: member.role, newRole };
      }

      if (member.role === 'company_admin' && member.status === 'active') {
        await assertAnotherActiveAdmin(tx, tenantId, member.id);
      }

      // Decision G: a role change of an admin/viewer, or one that moves another
      // admin/viewer's first-admin-above (a promotion/demotion changes who is
      // an admin), needs the caller in the affected authority sets.
      const pointerForGate =
        member.manager_id === null
          ? await defaultPointerFor(tx, tenantId, memberUserId)
          : member.manager_id;
      await assertMayChangeMember(
        tx,
        tenantId,
        caller,
        memberUserId,
        (tree) => {
          const changed = tree.get(memberUserId.toLowerCase());
          if (!changed) return;
          changed.role = nextRole;
          if (changed.managerId === null) changed.managerId = pointerForGate;
        },
      );

      // Capture the requesters BEFORE the write: a removal re-parents the
      // reports, so the post-write subtree no longer contains them.
      const requesterIds = await approvalRequesters(
        tx,
        tenantId,
        memberUserId,
        member.role === ADMIN_ROLE || nextRole === ADMIN_ROLE,
      );
      const { approval: approvalBefore, jobs: jobBefore } =
        await captureApprovalSnapshots(tx, tenantId, requesterIds);

      // Plan 28-20: admins and viewers carry a pointer like everyone else, so a
      // role change never clears one. A member with none gets the default
      // (owner first), never from inside their own branch, probed for a loop.
      const assignedManager =
        member.manager_id === null ? pointerForGate : null;
      await tx.query(
        `update public.memberships
            set role = $2,
                manager_id = coalesce(manager_id, $3::uuid)
          where id = $1`,
        [member.id, newRole, assignedManager],
      );

      const details: Record<string, unknown> = {
        old_role: member.role,
        new_role: newRole,
      };
      if (assignedManager) details['assigned_manager_id'] = assignedManager;
      await insertAuditRows(tx, this.logger, {
        actorUserId: caller.userId,
        tenantId,
        action: 'member.role_change',
        targetUserIds: [memberUserId],
        details,
      });
      await emitApprovalChanges(
        tx,
        tenantId,
        requesterIds,
        approvalBefore,
        jobBefore,
        caller.userId,
      );

      return { userId: memberUserId, oldRole: member.role, newRole };
    });
  }

  /**
   * Owner sets an employee's two job switches (CAP-1). Since
   * SPEC-employee-app-visibility, `canCreateJobs` is the resolved
   * `create_jobs` employee-app module; `jobApprovalRequired` stays on the
   * membership. One transaction updates both and writes one audit row — no
   * stored procedure.
   */
  async setJobSettings(
    caller: RequestUser,
    memberUserId: string,
    settings: { canCreateJobs: boolean; jobApprovalRequired: boolean },
  ): Promise<{
    userId: string;
    canCreateJobs: boolean;
    jobApprovalRequired: boolean;
  }> {
    if (!caller.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message:
          'Please finish setting up your company before managing employees.',
      });
    }
    const tenantId = caller.tenantId;
    await this.pgPool.withTransaction(async (tx) => {
      const locked = await tx.query<{
        id: string;
        role: MembershipRole;
        status: string;
        job_approval_required: boolean;
      }>(
        `select id, role, status, job_approval_required
           from public.memberships
          where user_id = $1 and tenant_id = $2
          for update`,
        [memberUserId, tenantId],
      );
      const member = locked.rows[0];
      if (!member || member.status !== 'active') {
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'This person is no longer an active member of your company.',
        });
      }
      if (member.role !== Role.EMPLOYEE) {
        throw new BadRequestException({
          // The same code the retired RPC answered, so the console's copy for
          // "not an employee" keeps working.
          error_code: ErrorCode.NOT_AN_EMPLOYEE,
          message: 'These job settings can only be changed for employees.',
        });
      }

      // Compare against the RESOLVED value, not the raw override: with the
      // company value on and no override, saving "off" must still write the
      // person's off — the raw column would say "already false" and silently
      // keep them creating jobs.
      const currentModule = await tx.query<{ enabled: boolean }>(
        `select enabled from public.effective_app_modules_v
          where membership_id = $1 and module_key = 'create_jobs'`,
        [member.id],
      );
      const oldCanCreate = currentModule.rows[0]?.enabled ?? false;
      const oldApproval = member.job_approval_required;
      if (
        oldCanCreate === settings.canCreateJobs &&
        oldApproval === settings.jobApprovalRequired
      ) {
        return;
      }

      if (oldCanCreate !== settings.canCreateJobs) {
        await tx.query(
          `insert into public.membership_app_modules
             (membership_id, tenant_id, module_key, enabled, updated_at, updated_by)
           values ($1, $2, 'create_jobs', $3, now(), $4)
           on conflict (membership_id, module_key) do update
             set enabled = excluded.enabled, updated_at = now(), updated_by = excluded.updated_by`,
          [member.id, tenantId, settings.canCreateJobs, caller.userId],
        );
      }
      if (oldApproval !== settings.jobApprovalRequired) {
        await tx.query(
          `update public.memberships
              set job_approval_required = $1, updated_at = now()
            where id = $2`,
          [settings.jobApprovalRequired, member.id],
        );
      }
      await insertAuditRows(tx, this.logger, {
        actorUserId: caller.userId,
        tenantId,
        action: 'member.job_settings_change',
        targetUserIds: [memberUserId],
        details: {
          old_can_create_jobs: oldCanCreate,
          new_can_create_jobs: settings.canCreateJobs,
          old_job_approval_required: oldApproval,
          new_job_approval_required: settings.jobApprovalRequired,
        },
      });
    });
    return {
      userId: memberUserId,
      canCreateJobs: settings.canCreateJobs,
      jobApprovalRequired: settings.jobApprovalRequired,
    };
  }

  /**
   * The former remove_member function, now a transaction: the caller is
   * checked before and after the tenant lock, the last active admin cannot be
   * removed, direct reports move to the removed member's manager (or become
   * unassigned when that manager is no longer active), and the removed row
   * stops pointing at anyone. One audit row per changed membership.
   */
  async remove(caller: RequestUser, memberUserId: string): Promise<void> {
    if (!caller.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message:
          'Please finish setting up your company before managing employees.',
      });
    }
    if (caller.userId === memberUserId) {
      if (caller.isOwner) throw ownerProtectedException();
      throw new ForbiddenException({
        error_code: ErrorCode.FORBIDDEN,
        message: 'You cannot remove yourself',
      });
    }
    const tenantId = caller.tenantId;

    await this.pgPool.withTransaction((tx) =>
      removeInTx(tx, {
        actorUserId: caller.userId,
        tenantId,
        memberUserId,
        caller,
        logger: this.logger,
      }),
    );
  }

  /**
   * The owner sets a member's "Reports to". Everything the DDL cannot express
   * happens here, in one transaction under the tenant lock: the target is not
   * the owner, the manager is an active enabled member of this company, the
   * assignment closes no loop, and the branch stays within the 20-level cap.
   * A request with no manager is not "unassigned" — it lands on the company's
   * default manager (story 24-8). Returns the updated member, so the client
   * sees the new chain and headcount immediately.
   */
  async setManager(
    caller: RequestUser,
    memberUserId: string,
    managerId: string | null,
  ): Promise<MemberView> {
    if (!caller.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message:
          'Please finish setting up your company before managing employees.',
      });
    }
    if (managerId !== null && managerId === memberUserId) {
      throw new UnprocessableEntityException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'A person cannot report to themselves',
      });
    }
    const tenantId = caller.tenantId;

    await this.pgPool.withTransaction(async (tx) => {
      await assertMayManageCompany(tx, caller, tenantId);
      await assertCompanyExists(tx, tenantId);
      await tx.query('select public.attendance_lock_tenant($1, true)', [
        tenantId,
      ]);
      await assertMayManageCompany(tx, caller, tenantId);

      const memberRes = await tx.query<{
        id: string;
        role: string;
        manager_id: string | null;
        is_owner: boolean;
        disabled: boolean;
      }>(
        `select m.id, m.role, m.manager_id, m.is_owner, u.disabled
           from public.memberships m
           join public.users u on u.id = m.user_id
          where m.user_id = $1 and m.tenant_id = $2 and m.status <> 'removed'
          for update`,
        [memberUserId, tenantId],
      );
      const member = memberRes.rows[0];
      // A disabled account is hidden from every member read (getMember
      // included), so writing a pointer for one would change the tree and then
      // answer not-found. Refuse before the write.
      if (!member || member.disabled) {
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'The person is not a member of this company',
        });
      }
      // Only the owner sits at the top and can never hold a pointer. Clearing
      // one is pointless but harmless, so only assignment refuses.
      if (managerId !== null && member.is_owner) {
        throw new ConflictException({
          error_code: ErrorCode.MEMBER_IS_ADMIN,
          message:
            'The owner sits at the top of the team and cannot report to anyone',
        });
      }

      // "No manager" is not a state (story 24-8): a clear hands the person to
      // the company's default manager, never from inside their own branch and
      // probed against a loop. The owner stays at the top with no pointer.
      const targetManagerId = member.is_owner
        ? null
        : (managerId ?? (await defaultPointerFor(tx, tenantId, memberUserId)));

      if (managerId !== null) {
        await assertManagerAssignable(tx, tenantId, memberUserId, managerId);
      }

      // A no-op assignment writes nothing and audits nothing.
      if (member.manager_id === targetManagerId) return;

      // Decision G: re-pointing an admin/viewer, or anyone whose move changes an
      // admin/viewer's first-admin-above, needs the authority set.
      await assertMayChangeMember(
        tx,
        tenantId,
        caller,
        memberUserId,
        (tree) => {
          const moved = tree.get(memberUserId.toLowerCase());
          if (moved) moved.managerId = targetManagerId;
        },
      );

      // Capture the requesters BEFORE the write so the before/after diff
      // walks the same set (the walk itself re-derives the current tree).
      const requesterIds = await approvalRequesters(tx, tenantId, memberUserId);
      const { approval: approvalBefore, jobs: jobBefore } =
        await captureApprovalSnapshots(tx, tenantId, requesterIds);
      await tx.query(
        `update public.memberships set manager_id = $2 where id = $1`,
        [member.id, targetManagerId],
      );
      await insertAuditRows(tx, this.logger, {
        actorUserId: caller.userId,
        tenantId,
        action: 'member.manager_change',
        targetUserIds: [memberUserId],
        details: {
          old_manager_id: member.manager_id,
          new_manager_id: targetManagerId,
        },
      });
      await emitApprovalChanges(
        tx,
        tenantId,
        requesterIds,
        approvalBefore,
        jobBefore,
        caller.userId,
      );
    });

    return this.getMember(caller, memberUserId);
  }

  /** The company's hierarchy fields for the named members, in one query. */
  private readHierarchy(
    tenantId: string,
    userIds: string[],
  ): Promise<Map<string, MemberHierarchy>> {
    return this.pgPool.withTransaction((tx) =>
      readMemberHierarchy(tx, tenantId, userIds),
    );
  }

  /**
   * The membership read behind GET/PATCH employment. Read straight from the
   * table by (user_id, tenant_id) with NO status filter: a removed member's
   * exit date is exactly what the owner fixes here, so unlike the member
   * lists this read must not hide removed rows.
   */
  private readEmploymentRow(
    tenantId: string,
    memberUserId: string,
  ): Promise<EmploymentRow | null> {
    return this.pgPool
      .withTransaction((tx) => readEmploymentInTx(tx, tenantId, memberUserId))
      .catch((err: unknown) => {
        this.logger.error('Failed to read the employment record:', {
          code: (err as { code?: string }).code,
        });
        throw new InternalServerErrorException({
          error_code: ErrorCode.INTERNAL_SERVER_ERROR,
          message: 'Failed to read the employment record',
        });
      });
  }

  async getEmployment(
    caller: RequestUser,
    memberUserId: string,
  ): Promise<EmploymentView> {
    if (!caller.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message:
          'Please finish setting up your company before managing employees.',
      });
    }
    const row = await this.readEmploymentRow(caller.tenantId, memberUserId);
    if (!row) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'The person is not a member of this company',
      });
    }
    return toEmploymentView(row);
  }

  /**
   * The owner saves one employee's employment record (CAP-13). Every rule is
   * judged on the state the row will have AFTER the save, so clearing the
   * join date and setting an exit in one request is refused the same way as
   * the two steps would be. Nothing here touches the database functions: the
   * write is a plain guarded UPDATE with an explicit field list, and the only
   * cross-writer hazard (a duplicate employee code) is probed here and
   * backstopped by mapping the database's 23505 to a 409.
   */
  async updateEmployment(
    caller: RequestUser,
    memberUserId: string,
    dto: UpdateEmploymentDto,
  ): Promise<EmploymentView> {
    if (!caller.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message:
          'Please finish setting up your company before managing employees.',
      });
    }
    const tenantId = caller.tenantId;
    // Read, rules, code probe and write in one transaction on the pg path the
    // import uses too (plan 5 P3): one error mapping for both.
    const saved = await this.pgPool.withTransaction(async (tx) => {
      const row = await readEmploymentInTx(tx, tenantId, memberUserId);
      if (!row) {
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'The person is not a member of this company',
        });
      }
      await assertMayEditPay(tx, tenantId, caller, memberUserId, {
        allowOwner: true,
      });
      // Rules and changed columns: employment-write.ts holds the one copy.
      const update = buildEmploymentUpdate(row, dto, istTodayIso());
      // A save that changes nothing writes no row and no audit entry.
      if (update.changedFields.length === 0) return { row, updated: null };
      // A changed code must stay unique inside this company. The probe names
      // the conflict; the write's 23505 mapping backstops a race.
      const code = update.updates['employee_code'];
      if (code !== undefined) {
        const clash = await tx.query<{ user_id: string }>(
          `select user_id::text as user_id from public.memberships
            where tenant_id = $1 and employee_code = $2`,
          [tenantId, code],
        );
        const other = clash.rows[0];
        if (other && other.user_id !== memberUserId) {
          throw duplicateCodeConflict(String(code));
        }
      }
      const updated = await writeEmploymentInTx(
        tx,
        tenantId,
        memberUserId,
        update,
      );
      return { row, updated, changedFields: update.changedFields };
    });
    if (!saved.updated) return toEmploymentView(saved.row);
    const { row, updated, changedFields } = saved;
    const admin = this.supabaseFactory.createAdmin();

    // Audit: what changed, never the values behind it (no PAN, DOB or bank
    // details are copied into the log). A failed audit entry must not undo
    // the member's save, so both a resolved error and a rejection (network)
    // log and move on, like the import audit.
    try {
      const auditCall = (await admin.rpc('write_audit_row', {
        p_actor: caller.userId,
        p_action: 'member.employment_update',
        p_tenant_id: tenantId,
        p_target_user: memberUserId,
        p_details: {
          changed_fields: changedFields,
          old_employee_code: row.employee_code,
          new_employee_code: updated.employee_code,
        },
      })) as { error: { code?: string; message?: string } | null };
      if (auditCall.error) {
        this.logger.error('Failed to write the employment audit entry:', {
          error: auditCall.error,
        });
      }
    } catch (auditError: unknown) {
      this.logger.error('Failed to write the employment audit entry:', {
        error: auditError,
      });
    }

    return toEmploymentView(updated);
  }

  async setDisabled(
    caller: RequestUser,
    userId: string,
    disabled: boolean,
  ): Promise<{ userId: string; disabled: boolean }> {
    const { data, error } = await this.supabaseFactory
      .createAdmin()
      .rpc('set_user_disabled', {
        p_caller: caller.userId,
        p_user_id: userId,
        p_disabled: disabled,
      });
    if (error) {
      throw this.mapError(error, 'Failed to update the account');
    }
    return { userId, disabled: data === true };
  }

  /**
   * A company admin reads their own company's rows. A platform admin reads the
   * named company's rows (X-Company-Id), or every row when none is named.
   */
  async auditLog(
    caller: RequestUser,
    limit: number | undefined,
    before: string | undefined,
    beforeId?: string,
  ): Promise<AuditLogEntry[]> {
    if (beforeId && !before) {
      // The id only refines the timestamp cursor; alone it would be ignored.
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'beforeId needs before',
      });
    }
    let query = this.supabaseFactory
      .createAdmin()
      .from('audit_log')
      .select(
        'id, created_at, actor_user_id, actor_is_platform_admin, tenant_id, action, target_user_id, details',
      )
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit ?? DEFAULT_AUDIT_LIMIT);

    if (!caller.platformAdmin) {
      // Never trust the caller to widen this: a company admin always has a company.
      query = query.eq('tenant_id', caller.tenantId);
    } else if (caller.tenantId) {
      query = query.eq('tenant_id', caller.tenantId);
    }
    if (before) {
      // With beforeId the cursor is (created_at, id), so rows that share one
      // timestamp are never skipped. Both values are validated by the DTO
      // (ISO date, UUID) and quoted here.
      query = beforeId
        ? query.or(
            `created_at.lt."${before}",and(created_at.eq."${before}",id.lt.${beforeId})`,
          )
        : query.lt('created_at', before);
    }

    const { data, error } = await query;
    if (error) {
      this.logger.error('Failed to read the audit log:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to read the audit log',
      });
    }
    return (data ?? []).map((r) => ({
      id: r.id as string,
      createdAt: r.created_at as string,
      actorUserId: r.actor_user_id as string,
      actorIsPlatformAdmin: r.actor_is_platform_admin as boolean,
      tenantId: (r.tenant_id as string | null) ?? null,
      action: r.action as string,
      targetUserId: (r.target_user_id as string | null) ?? null,
      details: (r.details as Record<string, unknown>) ?? {},
    }));
  }

  private mapError(
    error: { code?: string; hint?: string | null; message?: string },
    fallback: string,
  ): Error {
    const mapped = memberRpcException(error);
    if (mapped) return mapped;
    this.logger.error(`${fallback}:`, { error });
    return new InternalServerErrorException({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: fallback,
    });
  }
}
