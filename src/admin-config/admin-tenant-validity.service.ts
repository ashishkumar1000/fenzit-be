import {
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';

export interface TenantValidityResult {
  tenantId: string;
  validUntil: string;
}

@Injectable()
export class AdminTenantValidityService {
  private readonly logger = new Logger(AdminTenantValidityService.name);

  constructor(private readonly supabaseFactory: SupabaseClientFactory) {}

  /**
   * Manual extension (CAP-5): sets the company's subscription end. While the
   * company is still inside its trial window, the trial end moves with it, so
   * an extended trial keeps reading as a trial instead of flipping to the paid
   * plan name early. A company whose trial window has already passed is left
   * on its real plan.
   */
  async setValidity(
    actorId: string,
    tenantId: string,
    validUntil: string,
  ): Promise<TenantValidityResult> {
    const instant = Date.parse(validUntil);
    if (!Number.isFinite(instant)) {
      throw new UnprocessableEntityException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'validUntil must be an ISO-8601 date and time',
      });
    }
    const iso = new Date(instant).toISOString();
    const admin = this.supabaseFactory.createAdmin();

    // One read tells us whether the trial window is still open before the
    // update. Rare staff action, so the extra round trip is acceptable; the
    // response shape is unchanged.
    const { data: current, error: readError } = await admin
      .from('tenants')
      .select('id, trial_ends_at')
      .eq('id', tenantId)
      .maybeSingle<{ id: string; trial_ends_at: string | null }>();
    if (readError) {
      this.logger.error('Failed to read the company before setting validity:', {
        error: readError,
      });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to update the subscription end date',
      });
    }
    if (!current) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'Company not found',
      });
    }

    const trialEnd = current.trial_ends_at
      ? Date.parse(current.trial_ends_at)
      : Number.NaN;
    const trialStillOpen = Number.isFinite(trialEnd) && trialEnd > Date.now();
    const changes: {
      validity_until: string;
      updated_at: string;
      trial_ends_at?: string;
    } = {
      validity_until: iso,
      updated_at: new Date().toISOString(),
    };
    if (trialStillOpen && instant > trialEnd) {
      changes.trial_ends_at = iso;
    }

    const { data, error } = await admin
      .from('tenants')
      .update(changes)
      .eq('id', tenantId)
      .select('id, validity_until')
      .maybeSingle<{ id: string; validity_until: string }>();
    if (error) {
      this.logger.error('Failed to set company validity:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to update the subscription end date',
      });
    }
    if (!data) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'Company not found',
      });
    }
    this.logger.log(
      `Company ${tenantId} subscription end set to ${iso} by ${actorId}`,
    );
    return {
      tenantId: data.id,
      validUntil: new Date(data.validity_until).toISOString(),
    };
  }
}
