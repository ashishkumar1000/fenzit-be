import { assertMayEditPay } from '../members/write-guard';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SupabaseClientFactory } from '../common/factories/supabase-client.factory';
import { ErrorCode } from '../common/enums/error-code.enum';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  internalError,
  requireTenant,
  validationError,
  writeAuditRow,
} from './payroll.helpers';
import { moneyText } from './formula';
import {
  assertBasicComponent,
  priceStructure,
  previewStructure,
  validateStructureLines,
  type LibraryComponentRow,
  type StoredLine,
} from './structure-lines';
import {
  PreviewSalaryStructureDto,
  PutSalaryStructureDto,
  SalaryStructureLineView,
  SalaryStructurePreviewView,
  SalaryStructureView,
} from './dto/salary-structures.dto';

/** A structure row as stored. */
interface SalaryStructureRow {
  id: string;
  tenant_id: string;
  membership_id: string;
  effective_from: string;
  lines: unknown;
  created_at: string;
  updated_at: string;
}

interface MembershipRow {
  id: string;
  user_id: string;
}

const STRUCTURE_COLUMNS =
  'id, tenant_id, membership_id, effective_from, lines, created_at, updated_at';

/** Amount text normalised for the no-op compare, so "020000.00" and
 *  "20000.00" — the same money — do not read as a change. */
function normalisedForCompare(
  lines: StoredLine[],
): Array<Record<string, unknown>> {
  return lines.map((line) =>
    line.amount !== undefined
      ? {
          componentId: line.componentId,
          amount: moneyText(Number(line.amount)),
        }
      : { componentId: line.componentId, formula: line.formula },
  );
}

/** Key-order-insensitive JSON, for the identical-resave no-op check. */
function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (typeof v === 'object' && v !== null) {
      return Object.keys(v)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = sort((v as Record<string, unknown>)[key]);
          return acc;
        }, {});
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

/**
 * Per-employee effective-dated salary structures (CAP-2). A structure is a
 * dated revision: the one in effect for a run month is the latest
 * effective_from <= that month's first day (month-start resolution — a
 * mid-month-dated revision is first used by the NEXT month's run). A
 * same-date save REPLACES that dated row (upsert on the unique pair): the
 * dated row is the configuration for every month it governs, and locked
 * months keep run-time snapshots, so replacing config never rewrites pay
 * history. Lines are validated fully before anything is stored — component
 * ownership, amount XOR formula, formula shape, operand closure, cycles
 * (naming the chain), zero-operand division, negative results, and the
 * company's basic component must be present. Zero database functions: every
 * read and write is a guarded table statement with an explicit tenant
 * filter.
 */
@Injectable()
export class SalaryStructuresService {
  private readonly logger = new Logger(SalaryStructuresService.name);

  constructor(private readonly supabaseFactory: SupabaseClientFactory) {}

  /** The employee's dated revisions, oldest first, names resolved at read. */
  async list(
    user: RequestUser,
    memberUserId: string,
  ): Promise<SalaryStructureView[]> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();

    const membership = await this.readMembershipRow(
      admin,
      tenantId,
      memberUserId,
    );
    const library = await this.readLibrary(admin, tenantId);

    const { data: rows, error } = await admin
      .from('salary_structures')
      .select(STRUCTURE_COLUMNS)
      .eq('tenant_id', tenantId)
      .eq('membership_id', membership.id)
      .order('effective_from', { ascending: true });
    if (error) {
      this.logger.error('Failed to list the salary structures:', { error });
      throw internalError('Failed to load the salary structures');
    }

    return ((rows ?? []) as unknown as SalaryStructureRow[]).map((row) =>
      this.toView(row, library),
    );
  }

  /**
   * Saves one dated revision (create, or replace the same-date revision).
   * Every validation runs against the save payload's own lines, so a
   * rejection never leaves a half-valid structure behind.
   */
  async save(
    user: RequestUser,
    memberUserId: string,
    dto: PutSalaryStructureDto,
  ): Promise<SalaryStructureView> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();

    const membership = await this.readMembershipRow(
      admin,
      tenantId,
      memberUserId,
    );
    await assertMayEditPay(admin, tenantId, user, memberUserId, {
      requireActive: true,
    });
    const library = await this.readLibrary(admin, tenantId);

    const { stored: storedJson, inputs } = validateStructureLines(
      dto.lines,
      library,
    );
    // Completeness (the company's basic component) is reported before any
    // formula complaint, so a structure missing Basic hears about that.
    assertBasicComponent(library, storedJson);
    // And it must evaluate: cycles, zero-operand division and negatives are
    // refused here, before anything is stored.
    priceStructure(inputs);

    // An identical re-save of the same dated revision writes nothing and
    // audits nothing (the employment-save precedent): the owner pressing
    // save twice must not manufacture a change trail.
    const { data: existing, error: existingError } = await admin
      .from('salary_structures')
      .select(STRUCTURE_COLUMNS)
      .eq('tenant_id', tenantId)
      .eq('membership_id', membership.id)
      .eq('effective_from', dto.effectiveFrom)
      .maybeSingle<SalaryStructureRow>();
    if (existingError) {
      this.logger.error('Failed to read the existing salary structure:', {
        error: existingError,
      });
      throw internalError('Failed to save the salary structure');
    }
    if (
      existing &&
      canonicalJson(existing.lines) ===
        canonicalJson(normalisedForCompare(storedJson))
    ) {
      return this.toView(existing, library);
    }

    const { data: row, error } = await admin
      .from('salary_structures')
      .upsert(
        {
          tenant_id: tenantId,
          membership_id: membership.id,
          effective_from: dto.effectiveFrom,
          lines: storedJson,
          // No trigger exists (the zero-functions boundary forbids one), so
          // the payload stamps the column itself: harmless on insert,
          // correct on the same-date replace, which otherwise keeps the
          // original updated_at while the answer reports it as fresh.
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'membership_id,effective_from' },
      )
      .select(STRUCTURE_COLUMNS)
      .single<SalaryStructureRow>();
    if (error) {
      // The unique (membership_id, effective_from) pair raced a concurrent
      // save of the same date: a 409 naming the date, never a raw 500.
      if (error.code === '23505') {
        throw validationError(
          `Another save of the ${dto.effectiveFrom} revision landed first — reload and try again`,
        );
      }
      if (error.code === 'PGRST116') {
        // The membership vanished between this read and the write.
        throw new NotFoundException({
          error_code: ErrorCode.RESOURCE_NOT_FOUND,
          message: 'The person is not a member of this company',
        });
      }
      this.logger.error('Failed to save the salary structure:', { error });
      throw internalError('Failed to save the salary structure');
    }

    await this.writeStructureAudit(admin, user.userId, tenantId, memberUserId, {
      action: 'payroll.structure_saved',
      effectiveFrom: dto.effectiveFrom,
      changedFields: ['lines'],
    });
    return this.toView(row, library);
  }

  // -- draft preview -------------------------------------------------------

  /**
   * The monthly gross a DRAFT structure would pay, with each line's own
   * computed amount — what the editor shows before the owner saves. Nothing
   * is written and no date is involved: the lines go through the save path's
   * own validation (component ownership in this company, amount XOR formula,
   * formula shape, evaluation) and the report's own calculator, so the
   * preview cannot disagree with the saved revision by a paisa.
   *
   * The basic-component rule is deliberately NOT applied here: a preview is
   * useful while the owner is still adding lines, and completeness is the
   * save's call.
   */
  async preview(
    user: RequestUser,
    memberUserId: string,
    dto: PreviewSalaryStructureDto,
  ): Promise<SalaryStructurePreviewView> {
    const tenantId = requireTenant(user);
    const admin = this.supabaseFactory.createAdmin();

    // Same 404 as the save: a preview for someone outside this company is a
    // mistake worth naming, not an empty calculation.
    await this.readMembershipRow(admin, tenantId, memberUserId);
    const library = await this.readLibrary(admin, tenantId);
    // A draft with no lines is a real state the editor passes through (the
    // owner deletes the last line). It pays nothing, so it prices as zero —
    // the save's "at least one line" rule is not a preview rule.
    if (dto.lines.length === 0) {
      return { monthlyGross: moneyText(0), lines: [] };
    }
    const { inputs } = validateStructureLines(dto.lines, library);
    return priceStructure(inputs);
  }

  // -- reads --------------------------------------------------------------

  private async readMembershipRow(
    admin: ReturnType<SupabaseClientFactory['createAdmin']>,
    tenantId: string,
    memberUserId: string,
  ): Promise<MembershipRow> {
    const { data, error } = await admin
      .from('memberships')
      .select('id, user_id')
      .eq('tenant_id', tenantId)
      .eq('user_id', memberUserId)
      .maybeSingle<MembershipRow>();
    if (error) {
      this.logger.error('Failed to read the membership:', { error });
      throw internalError('Failed to load the salary structures');
    }
    if (!data) {
      throw new NotFoundException({
        error_code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'The person is not a member of this company',
      });
    }
    return data;
  }

  /** The whole library (names + basic + active flags) — a small config table. */
  private async readLibrary(
    admin: ReturnType<SupabaseClientFactory['createAdmin']>,
    tenantId: string,
  ): Promise<LibraryComponentRow[]> {
    const { data, error } = await admin
      .from('salary_components')
      .select('id, name, is_basic, active')
      .eq('tenant_id', tenantId);
    if (error) {
      this.logger.error('Failed to read the component library:', { error });
      throw internalError('Failed to load the salary structures');
    }
    return data ?? [];
  }

  /** One dated revision as the API answers it (computed amounts included). */
  private toView(
    row: SalaryStructureRow,
    library: LibraryComponentRow[],
  ): SalaryStructureView {
    const nameById = new Map(library.map((c) => [c.id, c.name]));
    const storedLines = Array.isArray(row.lines)
      ? (row.lines as StoredLine[])
      : [];
    const inputs = storedLines
      .filter((line) => typeof line?.componentId === 'string')
      .map((line) => ({
        componentId: line.componentId,
        name: nameById.get(line.componentId) ?? line.componentId,
        amount: line.amount !== undefined ? Number(line.amount) : undefined,
        formula: line.formula,
      }));
    // Stored rows passed this evaluation at save time and lines are
    // self-contained (references resolve inside the row), so it still
    // evaluates; a failure degrades the display instead of failing the read.
    // The per-line amounts are the draft preview's own figures.
    const preview = previewStructure(inputs);
    const computedById = new Map<string, string>(
      preview.ok
        ? preview.preview.lines.map((line) => [
            line.componentId,
            line.computedAmount,
          ])
        : [],
    );

    const lines: SalaryStructureLineView[] = storedLines.map((line) => {
      const view: SalaryStructureLineView = {
        componentId: line.componentId,
        componentName: nameById.get(line.componentId) ?? 'A removed component',
      };
      if (line.amount !== undefined) {
        view.amount = line.amount;
        view.computedAmount = moneyText(Number(line.amount));
      } else {
        view.formula = line.formula;
        const computed = computedById.get(line.componentId);
        if (computed !== undefined) view.computedAmount = computed;
      }
      return view;
    });

    return {
      effectiveFrom: row.effective_from,
      lines,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // -- audit --------------------------------------------------------------

  private async writeStructureAudit(
    admin: ReturnType<SupabaseClientFactory['createAdmin']>,
    actorId: string,
    tenantId: string,
    memberUserId: string,
    entry: { action: string; effectiveFrom: string; changedFields: string[] },
  ): Promise<void> {
    await writeAuditRow(admin, this.logger, 'structure', {
      actorId,
      tenantId,
      action: entry.action,
      targetUser: memberUserId,
      details: {
        changed_fields: entry.changedFields,
        effective_from: entry.effectiveFrom,
      },
    });
  }
}
