import { Module } from '@nestjs/common';
import { PgModule } from '../common/pg/pg.module';
import { SupabaseModule } from '../supabase/supabase.module';
import { AppModulesModule } from '../app-modules/app-modules.module';
import { StorageModule } from '../storage/storage.module';
import { PayrollRunController } from './payroll-run.controller';
import { PayrollRunEngineService } from './payroll-run-engine.service';
import { PayrollRunOverrideService } from './payroll-run-override.service';
import { PayrollRunService } from './payroll-run.service';
import { DeductionHeadsService } from './deduction-heads.service';
import { PayrollAuditService } from './payroll-audit.service';
import { PayrollComponentsController } from './payroll-components.controller';
import { PayrollComponentsService } from './payroll-components.service';
import { PayrollConfigController } from './payroll-config.controller';
import { PayrollClock } from './payroll-clock.service';
import { PayrollHeadsController } from './payroll-heads.controller';
import { PayrollLockService } from './payroll-lock.service';
import { PayrollApproveService } from './payroll-approve.service';
import { PayrollMonthStatusService } from './payroll-month-status.service';
import { PayrollStatutoryController } from './payroll-statutory.controller';
import { PayrollSettingsService } from './payroll-settings.service';
import { PayrollPfConfigService } from './pf-config.service';
import { PayrollPfExclusionService } from './pf-exclusion.service';
import { PayrollEsiController } from './payroll-esi.controller';
import { PayrollEsiMcExportService } from './esi-mc-export.service';
import { PayrollEsiConfigService } from './esi-config.service';
import { PayrollEsiExclusionService } from './esi-exclusion.service';
import { PayrollPayslipsController } from './payroll-payslips.controller';
import { PayrollPayslipsService } from './payroll-payslips.service';
import { PayrollSalaryExportService } from './salary-export.service';
import { PayrollOffCycleController } from './payroll-offcycle.controller';
import { PayrollOffCycleService } from './payroll-offcycle.service';
import { PayrollOffCycleCancelService } from './offcycle-cancel.service';
import { PayrollOffCycleRepeatCancelService } from './offcycle-repeat-cancel.service';
import { PayrollOffCycleRepeatService } from './offcycle-repeat.service';
import { PayrollOffCycleUpdateService } from './offcycle-update.service';
import { SalaryStructuresController } from './salary-structures.controller';
import { SalaryStructuresService } from './salary-structures.service';
import { PayrollRevisionsController } from './salary-revisions.controller';
import { SalaryRevisionsService } from './salary-revisions.service';

/**
 * Payroll (epic 23): the salary component library, per-employee salary
 * structures (23-3), the payroll settings + month-status read (23-4; 28-3
 * replaced the calendar with one divisor setting and the salary month),
 * and the deduction heads + statutory engine (23-5), the monthly run engine
 * (23-6) and the permanent month lock + audit trail read (23-7); the payslip
 * snapshot surface + Form V PDF requests (23-8) and off-cycle payout land
 * story by story. Table writes through
 * the service client only — no database
 * functions (the zero-RPC boundary). No imports from attendance/ or members/
 * internals: the day-status grid comes from common/day-status (shared), the
 * membership probe is a guarded table read, same as every other module
 * keeps its seams.
 */
@Module({
  imports: [SupabaseModule, PgModule, StorageModule, AppModulesModule],
  controllers: [
    PayrollComponentsController,
    SalaryStructuresController,
    PayrollRevisionsController,
    PayrollConfigController,
    PayrollHeadsController,
    PayrollStatutoryController,
    PayrollEsiController,
    PayrollRunController,
    PayrollPayslipsController,
    PayrollOffCycleController,
  ],
  providers: [
    PayrollComponentsService,
    SalaryStructuresService,
    SalaryRevisionsService,
    PayrollClock,
    PayrollSettingsService,
    PayrollMonthStatusService,
    DeductionHeadsService,
    PayrollPfConfigService,
    PayrollPfExclusionService,
    PayrollEsiConfigService,
    PayrollEsiExclusionService,
    PayrollEsiMcExportService,
    PayrollRunService,
    PayrollRunEngineService,
    PayrollRunOverrideService,
    PayrollLockService,
    PayrollApproveService,
    PayrollAuditService,
    PayrollPayslipsService,
    PayrollSalaryExportService,
    PayrollOffCycleService,
    PayrollOffCycleUpdateService,
    PayrollOffCycleCancelService,
    PayrollOffCycleRepeatService,
    PayrollOffCycleRepeatCancelService,
  ],
})
export class PayrollModule {}
