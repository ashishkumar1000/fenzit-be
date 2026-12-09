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
  PayrollEsiExclusionsView,
  PayrollEsiExclusionView,
  PutPayrollEsiExclusionDto,
} from './dto/payroll-esi.dto';

interface MembershipProbe {
  id: string;
  esi_number: string | null;
}

interface ExclusionRow {
  excluded: boolean;
  updated_at: string;
}

/** A trimmed ESI number — a stray space is not a number. The console and the
 *  run engine must ask this same question. */
export function hasEsiNumber(row: { esi_number: string | null }): boolean {
  return Boolean(row.esi_number?.trim());
}

/**
 * The per-employee ESI exclusion, mirroring PF's: an employee with an ESI
 * (IP) number is deducted by default when the company switch covers the
 * month, so the owner may mark them not covered. Anyone without a number is
 * never deducted, so the write is refused rather than storing an inert flag.
 * Saving false when no row exists stores nothing. Zero database functions.
 */
@Injectable()
export class PayrollEsiExclusionService {
  private readonly logger = new Logger(PayrollEsiExclusionService.name);

  constructor(private readonly supabaseFactory: SupabaseClientFactory) {}

  private async probeMembership(
    admin: ReturnType<SupabaseClientFactory['createAdmin']>,
    tenantId: string,
    targetUserId: string,
  ): Promise<MembershipProbe> {
    const { data, error } = await admin
      .from('memberships')
      .select('id, esi_number')
      .eq('tenant_id', tenantId)
      .eq('user_id', targetUserId)
      .maybeSingle<MembershipProbe>();
    if (error) {
      this.logger.error('Failed to read the membership for ESI exclusion:', {
        error,
      });
      throw internalError('Failed to load the ESI exclusion');
    }
    if (!data) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'No member with that id in your company',
      });
    }
    return data;
  }

  /** The exclusions on file plus the active, non-owner roster split by
   *  whether an ESI number is on record (the console locks the rest). */
  async list(user: RequestUser): Promise<PayrollEsiExclusionsView> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const [exclusions, members] = await Promise.all([
      admin
        .from('payroll_esi_exclusions')
        .select('membership_id')
        .eq('tenant_id', tenantId)
        .eq('excluded', true),
      admin
        .from('memberships')
        .select('id, esi_number')
        .eq('tenant_id', tenantId)
        .eq('is_owner', false)
        .eq('status', 'active'),
    ]);
    if (exclusions.error || members.error) {
      this.logger.error('Failed to read the ESI exclusions:', {
        error: exclusions.error ?? members.error,
      });
      throw internalError('Failed to load the ESI exclusions');
    }
    const configured = new Set<string>();
    const missing: string[] = [];
    for (const row of (members.data ?? []) as unknown as MembershipProbe[]) {
      if (hasEsiNumber(row)) configured.add(row.id);
      else missing.push(row.id);
    }
    return {
      // An old true row for someone now missing a number is not a stop.
      membershipIds: (
        (exclusions.data ?? []) as unknown as Array<{ membership_id: string }>
      )
        .map((row) => row.membership_id)
        .filter((id) => configured.has(id)),
      configuredMembershipIds: [...configured],
      missingEsiNumberMembershipIds: missing,
    };
  }

  async read(
    user: RequestUser,
    targetUserId: string,
  ): Promise<PayrollEsiExclusionView> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const membership = await this.probeMembership(
      admin,
      tenantId,
      targetUserId,
    );
    const { data: row, error } = await admin
      .from('payroll_esi_exclusions')
      .select('excluded, updated_at')
      .eq('tenant_id', tenantId)
      .eq('membership_id', membership.id)
      .maybeSingle<ExclusionRow>();
    if (error) {
      this.logger.error('Failed to read the ESI exclusion:', { error });
      throw internalError('Failed to load the ESI exclusion');
    }
    return {
      excluded: Boolean(row?.excluded) && hasEsiNumber(membership),
      updatedAt: row?.updated_at ?? new Date(0).toISOString(),
    };
  }

  async save(
    user: RequestUser,
    targetUserId: string,
    dto: PutPayrollEsiExclusionDto,
  ): Promise<PayrollEsiExclusionView> {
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
    if (dto.excluded && !hasEsiNumber(membership)) {
      throw validationError(
        'this employee does not have an ESI number, so ESI is never deducted — there is nothing to stop',
      );
    }

    const { data: existing, error: existingError } = await admin
      .from('payroll_esi_exclusions')
      .select('excluded, updated_at')
      .eq('tenant_id', tenantId)
      .eq('membership_id', membership.id)
      .maybeSingle<ExclusionRow>();
    if (existingError) {
      this.logger.error('Failed to read the existing ESI exclusion:', {
        error: existingError,
      });
      throw internalError('Failed to save the ESI exclusion');
    }
    if (existing && existing.excluded === dto.excluded) {
      return { excluded: existing.excluded, updatedAt: existing.updated_at };
    }
    if (!existing && !dto.excluded) {
      return { excluded: false, updatedAt: new Date(0).toISOString() };
    }

    const { data: row, error } = await admin
      .from('payroll_esi_exclusions')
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
      this.logger.error('Failed to save the ESI exclusion:', { error });
      throw internalError('Failed to save the ESI exclusion');
    }

    await writeAuditRow(admin, this.logger, 'ESI exclusion', {
      actorId: user.userId,
      tenantId,
      action: 'payroll.esi_exclusion_set',
      targetUser: targetUserId,
      details: { excluded: dto.excluded },
    });
    return { excluded: row.excluded, updatedAt: row.updated_at };
  }
}
