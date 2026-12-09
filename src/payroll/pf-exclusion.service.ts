import { assertMayEditPay } from '../members/write-guard';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { ErrorCode } from '../common/enums/error-code.enum';
import {
  internalError,
  requireTenant,
  validationError,
  writeAuditRow,
} from './payroll.helpers';
import {
  PayrollPfExclusionsView,
  PayrollPfExclusionView,
  PutPayrollPfExclusionDto,
} from './dto/payroll-deductions.dto';
import { hasBothPfNumbers } from './pf-config.service';

interface MembershipProbe {
  id: string;
  uan_number: string | null;
  pf_account_number: string | null;
}

interface ExclusionRow {
  excluded: boolean;
  updated_at: string;
}

/**
 * The per-employee PF exclusion: PF is deducted by default for an employee
 * who carries both a PF account number and a UAN, so the owner may mark that
 * employee not covered. Anyone missing either number is never deducted, so
 * the write is refused rather than storing an inert flag. Saving false when
 * no row exists stores nothing (false is what absence already means). Zero
 * database functions.
 */
@Injectable()
export class PayrollPfExclusionService {
  private readonly logger = new Logger(PayrollPfExclusionService.name);

  constructor(private readonly supabaseFactory: SupabaseClientFactory) {}

  /** The membership row must exist in the caller's company. */
  private async probeMembership(
    admin: ReturnType<SupabaseClientFactory['createAdmin']>,
    tenantId: string,
    targetUserId: string,
  ): Promise<MembershipProbe> {
    const { data, error } = await admin
      .from('memberships')
      .select('id, uan_number, pf_account_number')
      .eq('tenant_id', tenantId)
      .eq('user_id', targetUserId)
      .maybeSingle<MembershipProbe>();
    if (error) {
      this.logger.error('Failed to read the membership for PF exclusion:', {
        error,
      });
      throw internalError('Failed to load the PF exclusion');
    }
    if (!data) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'No member with that id in your company',
      });
    }
    return data;
  }

  /** The company's exclusions on file plus the active roster split by which
   *  PF numbers are on record: both (deducted by default, may be marked not
   *  covered), only a UAN, only a PF account, or neither. The last three are
   *  never deducted, so the console locks them and says what is missing. Both
   *  reads are tenant-scoped and only name the active, non-owner people the
   *  roster can show. */
  async list(user: RequestUser): Promise<PayrollPfExclusionsView> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const [exclusions, members] = await Promise.all([
      admin
        .from('payroll_pf_exclusions')
        .select('membership_id')
        .eq('tenant_id', tenantId)
        .eq('excluded', true),
      admin
        .from('memberships')
        .select('id, uan_number, pf_account_number')
        .eq('tenant_id', tenantId)
        .eq('is_owner', false)
        .eq('status', 'active'),
    ]);
    if (exclusions.error) {
      this.logger.error('Failed to read the PF exclusions:', {
        error: exclusions.error,
      });
      throw internalError('Failed to load the PF exclusions');
    }
    if (members.error) {
      this.logger.error('Failed to read the PF roster numbers:', {
        error: members.error,
      });
      throw internalError('Failed to load the PF exclusions');
    }
    const rows = (members.data ?? []) as unknown as Array<{
      id: string;
      uan_number: string | null;
      pf_account_number: string | null;
    }>;
    // Every active person is classified exactly once, so the console can name
    // the missing number instead of guessing.
    const configured = new Set<string>();
    const missingPfAccount: string[] = [];
    const missingUan: string[] = [];
    const missingBoth: string[] = [];
    for (const row of rows) {
      if (hasBothPfNumbers(row)) configured.add(row.id);
      else if (row.uan_number?.trim()) missingPfAccount.push(row.id);
      else if (row.pf_account_number?.trim()) missingUan.push(row.id);
      else missingBoth.push(row.id);
    }
    return {
      // Only ids the console can actually switch: an old true row for someone
      // missing a number is not a stop (they are never deducted anyway).
      membershipIds: (
        (exclusions.data ?? []) as unknown as Array<{
          membership_id: string;
        }>
      )
        .map((row) => row.membership_id)
        .filter((id) => configured.has(id)),
      configuredMembershipIds: [...configured],
      missingPfAccountMembershipIds: missingPfAccount,
      missingUanMembershipIds: missingUan,
      missingBothMembershipIds: missingBoth,
    };
  }

  async read(
    user: RequestUser,
    targetUserId: string,
  ): Promise<PayrollPfExclusionView> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const membership = await this.probeMembership(
      admin,
      tenantId,
      targetUserId,
    );

    const { data: row, error } = await admin
      .from('payroll_pf_exclusions')
      .select('excluded, updated_at')
      .eq('tenant_id', tenantId)
      .eq('membership_id', membership.id)
      .maybeSingle<ExclusionRow>();
    if (error) {
      this.logger.error('Failed to read the PF exclusion:', { error });
      throw internalError('Failed to load the PF exclusion');
    }
    return {
      // A stored true row is only a stop for someone the rule could deduct
      // from; anything else reads as covered, the same as the list says.
      excluded: Boolean(row?.excluded) && hasBothPfNumbers(membership),
      updatedAt: row?.updated_at ?? new Date(0).toISOString(),
    };
  }

  async save(
    user: RequestUser,
    targetUserId: string,
    dto: PutPayrollPfExclusionDto,
  ): Promise<PayrollPfExclusionView> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const membership = await this.probeMembership(
      admin,
      tenantId,
      targetUserId,
    );
    await assertMayEditPay(admin, tenantId, user, targetUserId, {
      requireActive: true,
    });

    // Someone missing either number is never deducted, so there is nothing to
    // stop; accepting the flag would store and audit a no-op.
    if (dto.excluded && !hasBothPfNumbers(membership)) {
      throw validationError(
        'this employee does not have both a PF account number and a UAN, so PF is never deducted — there is nothing to stop',
      );
    }

    const { data: existing, error: existingError } = await admin
      .from('payroll_pf_exclusions')
      .select('excluded, updated_at')
      .eq('tenant_id', tenantId)
      .eq('membership_id', membership.id)
      .maybeSingle<ExclusionRow>();
    if (existingError) {
      this.logger.error('Failed to read the existing PF exclusion:', {
        error: existingError,
      });
      throw internalError('Failed to save the PF exclusion');
    }
    if (existing && existing.excluded === dto.excluded) {
      return { excluded: existing.excluded, updatedAt: existing.updated_at };
    }
    if (!existing && !dto.excluded) {
      // False is what absence already means — store nothing.
      return { excluded: false, updatedAt: new Date(0).toISOString() };
    }

    const { data: row, error } = await admin
      .from('payroll_pf_exclusions')
      .upsert(
        {
          tenant_id: tenantId,
          membership_id: membership.id,
          excluded: dto.excluded,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'tenant_id,membership_id' },
      )
      .select('excluded, updated_at')
      .single<ExclusionRow>();
    if (error) {
      this.logger.error('Failed to save the PF exclusion:', { error });
      throw internalError('Failed to save the PF exclusion');
    }

    await writeAuditRow(admin, this.logger, 'PF exclusion', {
      actorId: user.userId,
      tenantId,
      action: 'payroll.pf_exclusion_set',
      targetUser: targetUserId,
      details: { excluded: dto.excluded },
    });
    return { excluded: row.excluded, updatedAt: row.updated_at };
  }
}
