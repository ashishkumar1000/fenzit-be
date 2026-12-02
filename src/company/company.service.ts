import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import { StorageService } from '../storage/storage.service';
import { IMAGE_READ_TTL_SECONDS } from '../common/uploads/image-upload';
import {
  BusinessTypeItem,
  listActiveBusinessTypes,
  loadTenantBusinessTypes,
} from './business-types.repo';
import { UpdateCompanyDto } from './dto/update-company.dto';

/** The company details the app shows — same shape from GET /users/me and PATCH /company. */
export interface CompanySummary {
  id: string;
  companyName: string;
  gstin: string | null;
  address: string | null;
  stateCode: string;
  upiVpa: string | null;
  /** Short-lived link to the company logo, or null when none is set. */
  logoUrl: string | null;
  businessTypes: BusinessTypeItem[];
}

interface TenantRow {
  id: string;
  company_name: string;
  gstin: string | null;
  address: string | null;
  state_code: string;
  upi_vpa: string | null;
  logo_key: string | null;
}

@Injectable()
export class CompanyService {
  private readonly logger = new Logger(CompanyService.name);

  constructor(
    private readonly supabaseClientFactory: SupabaseClientFactory,
    private readonly storageService: StorageService,
  ) {}

  /** A logo link, or null when there is no logo or signing is unavailable. */
  private async presignLogoSafely(key: string | null): Promise<string | null> {
    if (!key) return null;
    try {
      return await this.storageService.presignReadUrl(
        key,
        IMAGE_READ_TTL_SECONDS,
      );
    } catch (error: unknown) {
      this.logger.warn('Could not sign the company logo link:', { error });
      return null;
    }
  }

  /** Active business types, for the picker. */
  async listBusinessTypes(): Promise<{ businessTypes: BusinessTypeItem[] }> {
    try {
      const admin = this.supabaseClientFactory.createAdmin();
      return { businessTypes: await listActiveBusinessTypes(admin) };
    } catch (error: unknown) {
      this.logger.error('Failed to list business types:', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to load business types',
      });
    }
  }

  /**
   * Owner-only (the route carries `@Can('company.manage')`). Tenant comes from
   * the verified request user, never from the body.
   */
  async updateCompany(
    user: RequestUser,
    dto: UpdateCompanyDto,
  ): Promise<CompanySummary> {
    if (!user.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'Company setup required',
      });
    }
    const tenantId = user.tenantId;
    const admin = this.supabaseClientFactory.createAdmin();

    // `company_name` is NOT NULL in the database and the DTO skips null, so a
    // tampered clear would otherwise become a 500. Answer the person instead.
    if (
      dto.companyName !== undefined &&
      (typeof dto.companyName !== 'string' || dto.companyName.trim() === '')
    ) {
      throw new UnprocessableEntityException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'Company name cannot be empty',
      });
    }

    try {
      // Types first: the set is written add-then-remove, so the company never
      // sits with no types between the two steps.
      if (dto.businessTypeCodes !== undefined) {
        await this.replaceBusinessTypes(admin, tenantId, dto.businessTypeCodes);
      }

      // One row update for every present company field, so a save is one
      // write. `companyName` can never be null; address/UPI clear on null.
      const changes: Record<string, string | null> = {};
      const changedFields: string[] = [];
      if (dto.companyName !== undefined) {
        changes['company_name'] = dto.companyName;
        changedFields.push('company_name');
      }
      if (dto.gstin !== undefined) {
        changes['gstin'] = dto.gstin;
        changedFields.push('gstin');
      }
      if (dto.address !== undefined) {
        changes['address'] = dto.address;
        changedFields.push('address');
      }
      if (dto.upiVpa !== undefined) {
        changes['upi_vpa'] = dto.upiVpa;
        changedFields.push('upi_vpa');
      }
      if (Object.keys(changes).length > 0) {
        const { error } = await admin
          .from('tenants')
          .update({ ...changes, updated_at: new Date().toISOString() })
          .eq('id', tenantId);
        if (error) throw error;
      }

      if (changedFields.length > 0) {
        await this.audit(user, 'company.details_update', {
          changed_fields: changedFields,
        });
      }

      return await this.getCompany(admin, tenantId);
    } catch (error: unknown) {
      if (error instanceof UnprocessableEntityException) throw error;
      this.logger.error('Failed to update company:', { error, tenantId });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to update company',
      });
    }
  }

  /** The company's details as the app shows them. */
  async getCompany(
    admin: SupabaseClient,
    tenantId: string,
  ): Promise<CompanySummary> {
    const { data, error } = await admin
      .from('tenants')
      .select('id, company_name, gstin, address, state_code, upi_vpa, logo_key')
      .eq('id', tenantId)
      .single<TenantRow>();
    if (error || !data) throw error ?? new Error('tenant not found');

    return {
      id: data.id,
      companyName: data.company_name,
      gstin: data.gstin,
      address: data.address,
      stateCode: data.state_code,
      upiVpa: data.upi_vpa,
      // A signing outage costs the logo, not the whole company read.
      logoUrl: await this.presignLogoSafely(data.logo_key),
      businessTypes: await loadTenantBusinessTypes(admin, tenantId),
    };
  }

  /** Best-effort: a failed audit never undoes the saved company details. */
  private async audit(
    user: RequestUser,
    action: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    try {
      const admin = this.supabaseClientFactory.createAdmin();
      const call = (await admin.rpc('write_audit_row', {
        p_actor: user.userId,
        p_action: action,
        p_tenant_id: user.tenantId,
        p_target_user: null,
        p_details: details,
      })) as { error: { message?: string } | null };
      if (call.error) {
        this.logger.error('Failed to write the company audit entry:', {
          error: call.error,
        });
      }
    } catch (auditError: unknown) {
      this.logger.error('Failed to write the company audit entry:', {
        error: auditError,
      });
    }
  }

  /**
   * Makes the company's set equal to `codes`. Unknown or inactive codes are a
   * 422 before anything is written. Insert first, then delete the rest.
   */
  private async replaceBusinessTypes(
    admin: SupabaseClient,
    tenantId: string,
    codes: string[],
  ): Promise<void> {
    const { data: catalog, error: catalogError } = await admin
      .from('business_types')
      .select('id, code')
      .in('code', codes)
      .eq('is_active', true)
      .returns<{ id: string; code: string }[]>();
    if (catalogError) throw catalogError;

    const ids = (catalog ?? []).map((row) => row.id);
    if (ids.length !== new Set(codes).size) {
      throw new UnprocessableEntityException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'One or more business types are not recognised',
      });
    }

    if (ids.length > 0) {
      const { error: upsertError } = await admin
        .from('tenant_business_types')
        .upsert(
          ids.map((id) => ({ tenant_id: tenantId, business_type_id: id })),
          { onConflict: 'tenant_id,business_type_id', ignoreDuplicates: true },
        );
      if (upsertError) throw upsertError;
    }

    let removeQuery = admin
      .from('tenant_business_types')
      .delete()
      .eq('tenant_id', tenantId);
    if (ids.length > 0) {
      removeQuery = removeQuery.not(
        'business_type_id',
        'in',
        `(${ids.join(',')})`,
      );
    }
    const { error: removeError } = await removeQuery;
    if (removeError) throw removeError;
  }
}
