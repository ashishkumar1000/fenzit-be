import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ErrorCode } from '../common/enums/error-code.enum';
import { Role } from '../common/enums/role.enum';
import {
  insertAuditRows,
  insertCompanyAuditRows,
} from '../common/members/audit-rows';
import {
  listCompanyMembers,
  type CompanyMember,
} from '../common/members/company-members';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { PgPoolFactory } from '../common/pg/pg-pool.factory';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import {
  APP_MODULE_DEFAULT,
  APP_MODULE_KEYS,
  APP_MODULE_LABEL,
  emptyAppModuleMap,
  isAppModuleKey,
  type AppModuleKey,
  type AppModuleMap,
} from './app-modules.types';

interface CatalogRow {
  key: AppModuleKey;
  label: string;
  description: string;
  default_enabled: boolean;
  sort_order: number;
}

interface ViewRow {
  membership_id: string;
  module_key: AppModuleKey;
  enabled: boolean;
  override_enabled: boolean | null;
  company_enabled: boolean | null;
  updated_at: string | null;
  updated_by: string | null;
}

export interface AppModuleSettingRow {
  key: AppModuleKey;
  label: string;
  description: string;
  defaultEnabled: boolean;
  companyEnabled: boolean;
  overrideCount: number;
}

export interface AppModuleSettings {
  modules: AppModuleSettingRow[];
  managersWithReports: Array<{
    userId: string;
    name: string | null;
    directReports: number;
  }>;
}

export interface AppModuleMemberRow {
  membershipId: string;
  userId: string;
  name: string | null;
  employeeCode: string;
  status: CompanyMember['status'];
  overrides: Partial<Record<AppModuleKey, boolean>>;
  effective: AppModuleMap;
}

export interface AppModuleMemberDetail {
  membershipId: string;
  userId: string;
  name: string | null;
  employeeCode: string;
  role: CompanyMember['role'];
  status: CompanyMember['status'];
  modules: Array<{
    key: AppModuleKey;
    label: string;
    companyEnabled: boolean;
    overrideEnabled: boolean | null;
    effective: boolean;
    updatedAt: string | null;
    updatedBy: string | null;
    updatedByName: string | null;
  }>;
}

export interface AppModuleMembersPage {
  rows: AppModuleMemberRow[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * The one resolver and the owner's read/write surface for the employee app's
 * components (SPEC-employee-app-visibility).
 *
 * Reads go through `effective_app_modules_v`, so the app, the console and every
 * enforcement point answer from the same resolution. Writes are plain guarded
 * SQL in one transaction with the audit row — no stored procedure (owner rule).
 */
@Injectable()
export class AppModulesService {
  private readonly logger = new Logger(AppModulesService.name);

  constructor(
    private readonly supabaseFactory: SupabaseClientFactory,
    private readonly pg: PgPoolFactory,
  ) {}

  /** The caller's own resolved map. No company answers the catalog defaults. */
  async resolveForUser(
    tenantId: string | null,
    userId: string,
  ): Promise<AppModuleMap> {
    const map = emptyAppModuleMap();
    if (!tenantId) return map;
    const admin = this.supabaseFactory.createAdmin();
    const { data, error } = await admin
      .from('effective_app_modules_v')
      .select('module_key, enabled')
      .eq('tenant_id', tenantId)
      .eq('user_id', userId);
    if (error) {
      this.logger.error('Failed to resolve app modules', { error });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'We could not load the app settings. Please try again.',
      });
    }
    for (const row of (data ?? []) as Array<{
      module_key: AppModuleKey;
      enabled: boolean;
    }>) {
      if (isAppModuleKey(row.module_key)) map[row.module_key] = row.enabled;
    }
    return map;
  }

  /** One primary-key read; the caller memoises it for the request. */
  async isEnabled(
    tenantId: string,
    userId: string,
    key: AppModuleKey,
  ): Promise<boolean> {
    const admin = this.supabaseFactory.createAdmin();
    const { data, error } = await admin
      .from('effective_app_modules_v')
      .select('enabled')
      .eq('tenant_id', tenantId)
      .eq('user_id', userId)
      .eq('module_key', key)
      .maybeSingle<{ enabled: boolean }>();
    if (error) {
      this.logger.error('Failed to read one app module', { error, key });
      throw new InternalServerErrorException({
        error_code: ErrorCode.INTERNAL_SERVER_ERROR,
        message: 'We could not load the app settings. Please try again.',
      });
    }
    return data?.enabled ?? APP_MODULE_DEFAULT[key];
  }

  /** Refuses a disabled module with the stable code the clients branch on. */
  async assertEnabled(
    tenantId: string,
    userId: string,
    key: AppModuleKey,
  ): Promise<void> {
    if (await this.isEnabled(tenantId, userId, key)) return;
    throw new ForbiddenException({
      error_code: ErrorCode.APP_MODULE_DISABLED,
      message: `Your company owner has turned off ${APP_MODULE_LABEL[key]}. Please contact them if you need access.`,
    });
  }

  // ── Owner reads ────────────────────────────────────────────────────────────

  async getSettings(user: RequestUser): Promise<AppModuleSettings> {
    const tenantId = this.requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const [catalog, company, overrides, managers] = await Promise.all([
      admin
        .from('app_modules')
        .select('key, label, description, default_enabled, sort_order')
        .order('sort_order', { ascending: true }),
      admin
        .from('company_app_modules')
        .select('module_key, enabled')
        .eq('tenant_id', tenantId),
      admin
        .from('effective_app_modules_v')
        .select('module_key')
        .eq('tenant_id', tenantId)
        .not('override_enabled', 'is', null),
      this.readManagersWithReports(admin, tenantId),
    ]);
    for (const result of [catalog, company, overrides]) {
      if (result.error) this.failRead('settings', result.error);
    }

    const companyByKey = new Map<string, boolean>();
    for (const row of (company.data ?? []) as Array<{
      module_key: string;
      enabled: boolean;
    }>) {
      companyByKey.set(row.module_key, row.enabled);
    }
    const counts = new Map<string, number>();
    for (const row of (overrides.data ?? []) as Array<{ module_key: string }>) {
      counts.set(row.module_key, (counts.get(row.module_key) ?? 0) + 1);
    }

    return {
      modules: ((catalog.data ?? []) as CatalogRow[]).map((row) => ({
        key: row.key,
        label: row.label,
        description: row.description,
        defaultEnabled: row.default_enabled,
        companyEnabled: companyByKey.get(row.key) ?? row.default_enabled,
        overrideCount: counts.get(row.key) ?? 0,
      })),
      managersWithReports: managers,
    };
  }

  async listMembers(
    user: RequestUser,
    query: { q?: string; page?: number; pageSize?: number },
  ): Promise<AppModuleMembersPage> {
    const tenantId = this.requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const all = await listCompanyMembers(admin, tenantId, {
      includeRemoved: false,
    });
    const configurable = all.filter((m) => m.role !== Role.COMPANY_ADMIN);

    const needle = (query.q ?? '').trim().toLowerCase();
    const digits = needle.replace(/\D/g, '');
    const filtered =
      needle === ''
        ? configurable
        : configurable.filter((m) => {
            if ((m.name ?? '').toLowerCase().includes(needle)) return true;
            if (m.employeeCode.toLowerCase().includes(needle)) return true;
            // A pasted number carries the country code the stored one omits
            // ("+91 98200 22222" vs "9820022222"), so compare the tail too.
            return (
              digits !== '' &&
              m.phoneNumber !== '' &&
              (m.phoneNumber.includes(digits) || digits.endsWith(m.phoneNumber))
            );
          });

    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.min(100, Math.max(1, query.pageSize ?? 20));
    const start = (page - 1) * pageSize;
    const pageRows = filtered.slice(start, start + pageSize);
    const modules = await this.readViewForMemberships(
      admin,
      tenantId,
      pageRows.map((m) => m.membershipId),
    );

    return {
      rows: pageRows.map((member) => this.toMemberRow(member, modules)),
      total: filtered.length,
      page,
      pageSize,
    };
  }

  async getMember(
    user: RequestUser,
    userId: string,
  ): Promise<AppModuleMemberDetail> {
    const tenantId = this.requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();
    const all = await listCompanyMembers(admin, tenantId, {
      includeRemoved: true,
    });
    const member = all.find((m) => m.userId === userId);
    if (!member) throw this.memberNotFound();

    const [catalog, view] = await Promise.all([
      admin
        .from('app_modules')
        .select('key, label, description, default_enabled, sort_order')
        .order('sort_order', { ascending: true }),
      admin
        .from('effective_app_modules_v')
        .select(
          'membership_id, module_key, enabled, override_enabled, company_enabled, updated_at, updated_by',
        )
        .eq('tenant_id', tenantId)
        .eq('membership_id', member.membershipId),
    ]);
    if (catalog.error) this.failRead('catalog', catalog.error);
    if (view.error) this.failRead('member settings', view.error);

    const byKey = new Map<string, ViewRow>();
    for (const row of (view.data ?? []) as ViewRow[])
      byKey.set(row.module_key, row);

    const actorIds = [
      ...new Set(
        [...byKey.values()]
          .map((row) => row.updated_by)
          .filter((id): id is string => id !== null),
      ),
    ];
    const names = new Map<string, string | null>();
    if (actorIds.length > 0) {
      const { data } = await admin
        .from('users')
        .select('id, name')
        .in('id', actorIds);
      for (const row of (data ?? []) as Array<{
        id: string;
        name: string | null;
      }>) {
        names.set(row.id, row.name);
      }
    }

    return {
      membershipId: member.membershipId,
      userId: member.userId,
      name: member.name,
      employeeCode: member.employeeCode,
      role: member.role,
      status: member.status,
      modules: ((catalog.data ?? []) as CatalogRow[]).map((row) => {
        const stored = byKey.get(row.key);
        return {
          key: row.key,
          label: row.label,
          companyEnabled: stored?.company_enabled ?? row.default_enabled,
          overrideEnabled: stored?.override_enabled ?? null,
          effective: stored?.enabled ?? row.default_enabled,
          updatedAt: stored?.updated_at ?? null,
          updatedBy: stored?.updated_by ?? null,
          updatedByName:
            stored?.updated_by != null
              ? (names.get(stored.updated_by) ?? null)
              : null,
        };
      }),
    };
  }

  // ── Owner writes ───────────────────────────────────────────────────────────

  async setCompanyModule(
    user: RequestUser,
    moduleKey: AppModuleKey,
    enabled: boolean,
  ): Promise<{ moduleKey: AppModuleKey; enabled: boolean }> {
    const tenantId = this.requireTenant(user);
    await this.pg.withTransaction(async (tx) => {
      // Serialise owners' saves for this company: read-compare-write is only
      // sound when the row cannot move between the read and the write.
      const locked = await tx.query(
        'select id from public.tenants where id = $1 for update',
        [tenantId],
      );
      if (locked.rowCount !== 1) throw this.companyNotFound();
      const current = await tx.query<{ enabled: boolean }>(
        'select enabled from public.company_app_modules where tenant_id = $1 and module_key = $2',
        [tenantId, moduleKey],
      );
      const oldValue = current.rows[0]?.enabled ?? null;
      if (oldValue === enabled) return;

      await tx.query(
        `insert into public.company_app_modules (tenant_id, module_key, enabled, updated_at, updated_by)
         values ($1, $2, $3, now(), $4)
         on conflict (tenant_id, module_key) do update
           set enabled = excluded.enabled, updated_at = now(), updated_by = excluded.updated_by`,
        [tenantId, moduleKey, enabled, user.userId],
      );
      await insertCompanyAuditRows(tx, this.logger, {
        actorUserId: user.userId,
        tenantId,
        action: 'app_module.company_change',
        details: { moduleKey, oldEnabled: oldValue, newEnabled: enabled },
      });
    });
    return { moduleKey, enabled };
  }

  async setMemberModule(
    user: RequestUser,
    targetUserId: string,
    moduleKey: AppModuleKey,
    enabled: boolean | null,
  ): Promise<{ moduleKey: AppModuleKey; enabled: boolean | null }> {
    const tenantId = this.requireTenant(user);
    await this.pg.withTransaction(async (tx) => {
      const locked = await tx.query<{
        id: string;
        role: CompanyMember['role'];
        status: CompanyMember['status'];
      }>(
        `select id, role, status from public.memberships
          where user_id = $1 and tenant_id = $2 for update`,
        [targetUserId, tenantId],
      );
      const member = locked.rows[0];
      // Only a removed membership is refused. Invited and deactivated people
      // stay configurable on purpose: the roster lists them so an owner can
      // set the value before someone joins (or while they are away), and the
      // override simply starts applying when they are active.
      if (!member || member.status === 'removed') throw this.memberNotFound();
      if (member.role === Role.COMPANY_ADMIN) {
        throw new BadRequestException({
          error_code: ErrorCode.NOT_AN_EMPLOYEE,
          message: 'You cannot change app access for the company owner.',
        });
      }

      const current = await tx.query<{ enabled: boolean }>(
        'select enabled from public.membership_app_modules where membership_id = $1 and module_key = $2',
        [member.id, moduleKey],
      );
      const oldValue = current.rows[0]?.enabled ?? null;

      if (enabled === null) {
        if (oldValue === null) return;
        await tx.query(
          'delete from public.membership_app_modules where membership_id = $1 and module_key = $2',
          [member.id, moduleKey],
        );
      } else {
        if (oldValue === enabled) return;
        await tx.query(
          `insert into public.membership_app_modules
             (membership_id, tenant_id, module_key, enabled, updated_at, updated_by)
           values ($1, $2, $3, $4, now(), $5)
           on conflict (membership_id, module_key) do update
             set enabled = excluded.enabled, updated_at = now(), updated_by = excluded.updated_by`,
          [member.id, tenantId, moduleKey, enabled, user.userId],
        );
      }

      await insertAuditRows(tx, this.logger, {
        actorUserId: user.userId,
        tenantId,
        action: 'app_module.member_change',
        targetUserIds: [targetUserId],
        details: { moduleKey, oldEnabled: oldValue, newEnabled: enabled },
      });
    });
    return { moduleKey, enabled };
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private requireTenant(user: RequestUser): string {
    if (!user.tenantId) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'Please finish setting up your company first.',
      });
    }
    return user.tenantId;
  }

  /** A company that cannot be locked is a company failure, not a person. */
  private companyNotFound(): NotFoundException {
    return new NotFoundException({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message:
        'Your company could not be found. Please contact Fenzit support.',
    });
  }

  private memberNotFound(): NotFoundException {
    return new NotFoundException({
      error_code: ErrorCode.RESOURCE_NOT_FOUND,
      message: 'This person is no longer an active member of your company.',
    });
  }

  private failRead(what: string, error: unknown): never {
    this.logger.error(`Failed to read app module ${what}`, { error });
    throw new InternalServerErrorException({
      error_code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: 'We could not load the app settings. Please try again.',
    });
  }

  private async readViewForMemberships(
    admin: SupabaseClient,
    tenantId: string,
    membershipIds: string[],
  ): Promise<Map<string, Map<AppModuleKey, ViewRow>>> {
    const out = new Map<string, Map<AppModuleKey, ViewRow>>();
    if (membershipIds.length === 0) return out;
    const { data, error } = await admin
      .from('effective_app_modules_v')
      .select(
        'membership_id, module_key, enabled, override_enabled, company_enabled, updated_at, updated_by',
      )
      .eq('tenant_id', tenantId)
      .in('membership_id', membershipIds);
    if (error) this.failRead('members', error);
    for (const row of (data ?? []) as ViewRow[]) {
      const perMember =
        out.get(row.membership_id) ?? new Map<AppModuleKey, ViewRow>();
      perMember.set(row.module_key, row);
      out.set(row.membership_id, perMember);
    }
    return out;
  }

  private toMemberRow(
    member: CompanyMember,
    modules: Map<string, Map<AppModuleKey, ViewRow>>,
  ): AppModuleMemberRow {
    const stored = modules.get(member.membershipId);
    const overrides: Partial<Record<AppModuleKey, boolean>> = {};
    const effective = emptyAppModuleMap();
    for (const key of APP_MODULE_KEYS) {
      const row = stored?.get(key);
      if (row?.override_enabled != null) overrides[key] = row.override_enabled;
      effective[key] = row?.enabled ?? APP_MODULE_DEFAULT[key];
    }
    return {
      membershipId: member.membershipId,
      userId: member.userId,
      name: member.name,
      employeeCode: member.employeeCode,
      status: member.status,
      overrides,
      effective,
    };
  }

  /** Who would lose their team screen if `your_team` were turned off. */
  private async readManagersWithReports(
    admin: SupabaseClient,
    tenantId: string,
  ): Promise<AppModuleSettings['managersWithReports']> {
    const { data, error } = await admin
      .from('memberships')
      .select('manager_id')
      .eq('tenant_id', tenantId)
      .eq('status', 'active')
      .not('manager_id', 'is', null);
    if (error) {
      // A caution line is not worth failing the settings read over.
      this.logger.warn('Failed to read reporting managers', { error });
      return [];
    }
    const counts = new Map<string, number>();
    for (const row of (data ?? []) as Array<{ manager_id: string }>) {
      counts.set(row.manager_id, (counts.get(row.manager_id) ?? 0) + 1);
    }
    if (counts.size === 0) return [];
    // Owners are outside the feature, so a company admin who approves people
    // is not someone the warning may name: their team screen never changes.
    const { data: roles } = await admin
      .from('memberships')
      .select('user_id, role')
      .eq('tenant_id', tenantId)
      .eq('status', 'active')
      .in('user_id', [...counts.keys()]);
    for (const row of (roles ?? []) as Array<{
      user_id: string;
      role: string;
    }>) {
      if (row.role === 'company_admin') counts.delete(row.user_id);
    }
    if (counts.size === 0) return [];
    const { data: people } = await admin
      .from('users')
      .select('id, name')
      .in('id', [...counts.keys()]);
    const names = new Map<string, string | null>();
    for (const row of (people ?? []) as Array<{
      id: string;
      name: string | null;
    }>) {
      names.set(row.id, row.name);
    }
    return [...counts.entries()].map(([userId, directReports]) => ({
      userId,
      name: names.get(userId) ?? null,
      directReports,
    }));
  }
}
