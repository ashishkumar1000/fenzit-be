import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { StorageService } from '../storage/storage.service';
import { ErrorCode } from '../common/enums/error-code.enum';
import { RequestUser } from '../common/interfaces/request-user.interface';
import {
  IMAGE_MAX_BYTES,
  IMAGE_MIME_TO_EXT,
  IMAGE_UPLOAD_TTL_SECONDS,
  confirmImageUpload,
} from '../common/uploads/image-upload';
import { CompanyService, type CompanySummary } from './company.service';
import { LogoUploadRequestDto } from './dto/logo-upload-request.dto';

interface TenantLogoRow {
  logo_key: string | null;
}

/**
 * The company's logo, stored in R2 the same way a person's photo is: the
 * browser asks for a presigned PUT, uploads straight to storage, then confirms
 * here. The confirm is the only gate — prefix ownership, size, content type
 * and magic bytes — and the old object is removed once the new key is saved.
 *
 * Permission is the route's (`company.manage`); the company always comes from
 * the verified request user, never from the body.
 */
@Injectable()
export class CompanyLogoService {
  private readonly logger = new Logger(CompanyLogoService.name);

  constructor(
    private readonly supabaseClientFactory: SupabaseClientFactory,
    private readonly storageService: StorageService,
    private readonly companyService: CompanyService,
  ) {}

  async requestUpload(user: RequestUser, dto: LogoUploadRequestDto) {
    const tenantId = this.requireTenant(user);
    const ext = IMAGE_MIME_TO_EXT[dto.mimeType];
    // Keyed under the company, so a confirm can check ownership.
    const key = `logos/${tenantId}/${randomUUID()}.${ext}`;
    const uploadUrl = await this.storageService.getPresignedUploadUrl(
      key,
      dto.mimeType,
      IMAGE_UPLOAD_TTL_SECONDS,
    );
    return {
      uploadUrl,
      key,
      expiresAt: new Date(
        Date.now() + IMAGE_UPLOAD_TTL_SECONDS * 1000,
      ).toISOString(),
      maxBytes: IMAGE_MAX_BYTES,
    };
  }

  /** Stores the uploaded image as the company logo and returns the company. */
  async confirmUpload(user: RequestUser, key: string): Promise<CompanySummary> {
    const tenantId = this.requireTenant(user);
    await confirmImageUpload(this.storageService, {
      key,
      keyPrefix: `logos/${tenantId}/`,
      label: 'Logo',
    });

    const admin = this.supabaseClientFactory.createAdmin();
    const { data: tenant, error: readError } = await admin
      .from('tenants')
      .select('logo_key')
      .eq('id', tenantId)
      .single<TenantLogoRow>();
    if (readError || !tenant) {
      this.logger.error('Failed to read the current logo:', {
        error: readError,
        tenantId,
      });
      await this.storageService.deleteObject(key);
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to save the logo',
      });
    }

    // Conditional on the key we read: two owners uploading at once then
    // cannot leave the loser's object orphaned — the loser sees zero rows and
    // deletes its own upload instead of silently pointing the row elsewhere.
    let write = admin
      .from('tenants')
      .update({ logo_key: key, updated_at: new Date().toISOString() })
      .eq('id', tenantId);
    write =
      tenant.logo_key === null
        ? write.is('logo_key', null)
        : write.eq('logo_key', tenant.logo_key);
    const { data: written, error: writeError } = await write.select('id');
    if (writeError) {
      this.logger.error('Failed to save the logo key:', {
        error: writeError,
        tenantId,
      });
      await this.storageService.deleteObject(key);
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to save the logo',
      });
    }
    if ((written?.length ?? 0) === 0) {
      // Another save replaced the logo while this upload was in flight. Drop
      // our object and say so: a plain 200 would show a logo we did not set.
      await this.storageService.deleteObject(key);
      throw new ConflictException({
        error_code: ErrorCode.IMAGE_UPLOAD_STALE,
        message: 'Someone else changed the logo. Try again.',
      });
    }

    if (tenant.logo_key && tenant.logo_key !== key) {
      await this.storageService.deleteObject(tenant.logo_key);
    }
    await this.audit(user, 'company.logo_update', {
      changed_fields: ['logo_key'],
    });
    return this.companyService.getCompany(admin, tenantId);
  }

  /** Removes the logo; the console falls back to the Fenzit mark. */
  async remove(user: RequestUser): Promise<CompanySummary> {
    const tenantId = this.requireTenant(user);
    const admin = this.supabaseClientFactory.createAdmin();
    const { data: tenant, error: readError } = await admin
      .from('tenants')
      .select('logo_key')
      .eq('id', tenantId)
      .single<TenantLogoRow>();
    if (readError || !tenant) {
      this.logger.error('Failed to read the current logo:', {
        error: readError,
        tenantId,
      });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'Failed to remove the logo',
      });
    }

    if (tenant.logo_key !== null) {
      // Conditional on the key we read: a save that lands between this read
      // and this write keeps its logo instead of being cleared by a stale
      // removal. Zero rows means someone else already changed it.
      const { data: cleared, error: writeError } = await admin
        .from('tenants')
        .update({ logo_key: null, updated_at: new Date().toISOString() })
        .eq('id', tenantId)
        .eq('logo_key', tenant.logo_key)
        .select('id');
      if (writeError) {
        this.logger.error('Failed to clear the logo key:', {
          error: writeError,
          tenantId,
        });
        throw new InternalServerErrorException({
          error_code: ErrorCode.INTERNAL_SERVER_ERROR,
          message: 'Failed to remove the logo',
        });
      }
      if ((cleared?.length ?? 0) === 0) {
        // A newer logo landed between the read and this write; it is not ours
        // to delete, and the row already differs from what we audited.
        return this.companyService.getCompany(admin, tenantId);
      }
      await this.storageService.deleteObject(tenant.logo_key);
      await this.audit(user, 'company.logo_remove', {
        changed_fields: ['logo_key'],
      });
    }
    return this.companyService.getCompany(admin, tenantId);
  }

  private requireTenant(user: RequestUser): string {
    if (!user.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'Company setup required',
      });
    }
    return user.tenantId;
  }

  /** Best-effort: a failed audit never undoes the saved logo. */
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
        this.logger.error('Failed to write the logo audit entry:', {
          error: call.error,
        });
      }
    } catch (auditError: unknown) {
      this.logger.error('Failed to write the logo audit entry:', {
        error: auditError,
      });
    }
  }
}
