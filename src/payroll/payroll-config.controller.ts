import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Can } from '../common/decorators/can.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  PayrollMonthStatusView,
  PayrollSettingsView,
  PutPayrollSettingsDto,
} from './dto/payroll-settings.dto';
import { AuditEntryView, LockView } from './dto/payroll-lock.dto';
import { PayrollAuditService } from './payroll-audit.service';
import { PayrollLockService } from './payroll-lock.service';
import { PayrollMonthStatusService } from './payroll-month-status.service';
import { PayrollSettingsService } from './payroll-settings.service';

/**
 * The payroll settings surface (28-3: the wage divisor), the month-status
 * read the console and the run gate consume, the permanent month lock
 * (CAP-9) and the audit-trail read (CAP-11). Company-admin only
 * (`payroll.config`, outside ADMIN_PERMISSIONS). One audit entry per real
 * change.
 */
@ApiTags('Payroll')
@ApiBearerAuth()
@Controller('payroll')
export class PayrollConfigController {
  constructor(
    private readonly settingsService: PayrollSettingsService,
    private readonly monthStatusService: PayrollMonthStatusService,
    private readonly lockService: PayrollLockService,
    private readonly auditService: PayrollAuditService,
  ) {}

  @Get('settings')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "The company's payroll settings: how a day's pay is worked out (the divisor, fixed-26 by default) and the first salary month (null until the first run)",
  })
  @ApiOkResponse({ type: PayrollSettingsView })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  getSettings(@CurrentUser() user: RequestUser) {
    return this.settingsService.get(user);
  }

  @Put('settings')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Set how a day's pay is worked out (fixed-26, fixed-30 or calendar). Used by the next run of the salary month; locked payslips keep their snapshot. Each change is audited with its old and new values; saving the current value changes nothing.",
  })
  @ApiOkResponse({ type: PayrollSettingsView })
  @ApiResponse({ status: 422, description: 'Not one of the three divisors' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  saveSettings(
    @CurrentUser() user: RequestUser,
    @Body() dto: PutPayrollSettingsDto,
  ) {
    return this.settingsService.saveDivisor(user, dto.divisorConvention);
  }

  @Get('months/:month')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'One month for payroll: the salary month (runnableMonth), whether this month can be run today and why not, the reminder phase, the salary month loose ends, the divisor and the last run divisor, the lock flag and why it is blocked (including staged extra payments), and the staged extra-payment count. Pass `current` for the salary month.',
  })
  @ApiOkResponse({
    type: PayrollMonthStatusView,
    description: 'The month status',
  })
  @ApiResponse({ status: 400, description: 'month must be YYYY-MM or current' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  monthStatus(@CurrentUser() user: RequestUser, @Param('month') month: string) {
    return this.monthStatusService.monthStatus(user, month);
  }

  @Post('months/:month/lock')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Permanently lock the salary month — its payslips, deductions and every attendance and leave date of the month become final. Only the company owner can lock, only once the month has ended, with a completed run on the current divisor, and not while a run is in progress. The lock date is each payslip's date of issue. There is no unlock: missed pay goes through an extra payment in the next salary month instead.",
  })
  @ApiOkResponse({
    type: LockView,
    description:
      'The lock, with the confirmation copy the admin accepted (the month-relative permanence statement and the next-month remedy; the staged list is always empty)',
  })
  @ApiResponse({
    status: 409,
    description:
      'Already locked, not the salary month, not ended yet, a run still in progress, no completed run yet ("run payroll first"), the divisor changed after the last run ("run again"), the month still has a Staged extra payment (PAYROLL_EXTRAS_NOT_IN_RUN), or the owner has not approved the latest run yet (PAYROLL_RUN_NOT_APPROVED)',
  })
  @ApiResponse({ status: 422, description: 'month must be YYYY-MM' })
  @ApiResponse({
    status: 403,
    description:
      'Not a company admin, or not the company owner ("Only {owner name} can lock salary"), or the company has no active owner',
  })
  lock(@CurrentUser() user: RequestUser, @Param('month') month: string) {
    return this.lockService.lock(user, month);
  }

  @Get('months/:month/lock')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "One month's lock — who locked it, when, and the confirmation copy. 404 while the month is unlocked (the month-status read carries the plain flag).",
  })
  @ApiOkResponse({ type: LockView })
  @ApiResponse({ status: 404, description: 'The month is not locked' })
  @ApiResponse({ status: 422, description: 'month must be YYYY-MM' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  getLock(@CurrentUser() user: RequestUser, @Param('month') month: string) {
    return this.lockService.get(user, month);
  }

  @Get('audit')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'The payroll audit trail: one entry per real payroll change (components, structures, heads, divisor, PF config, run overrides, runs, locks; older calendar and state-rules entries stay), newest first, up to 100.',
  })
  @ApiOkResponse({ type: [AuditEntryView] })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  audit(@CurrentUser() user: RequestUser) {
    return this.auditService.list(user);
  }
}
