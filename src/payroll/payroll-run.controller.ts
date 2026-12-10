import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Can } from '../common/decorators/can.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  PayrollRunOverrideListView,
  PayrollRunOverrideView,
  PayrollRunView,
  PostPayrollRunDto,
  PutPayrollRunOverrideDto,
} from './dto/payroll-run.dto';
import { PayrollRunService } from './payroll-run.service';
import { PayrollApproveService } from './payroll-approve.service';
import { PayrollRunOverrideService } from './payroll-run-override.service';

/**
 * The run lifecycle (CAP-3) and the per-employee run override (CAP-6).
 * Company-admin only (`payroll.config`). The run is async — POST answers
 * once the run is queued and the status polls.
 */
@ApiTags('Payroll')
@ApiBearerAuth()
@Controller('payroll')
export class PayrollRunController {
  constructor(
    private readonly runService: PayrollRunService,
    private readonly approveService: PayrollApproveService,
    private readonly overrideService: PayrollRunOverrideService,
  ) {}

  @Post('runs')
  @Can('payroll.config')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      "Enqueue the run for the company's salary month — accepted only for that month and only once it has ended (tenant time). The company's first run saves its first salary month. Async: poll GET /payroll/runs/:id.",
  })
  @ApiCreatedResponse({
    type: PayrollRunView,
    description:
      'The run was queued (an already-queued or running run for the month is returned as-is)',
  })
  @ApiResponse({
    status: 409,
    description:
      'The plain-English refusal: the month is locked, was paid outside Fenzit, has not ended yet, or an earlier month is not locked yet',
  })
  @ApiResponse({ status: 422, description: 'month must be YYYY-MM' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  enqueue(@CurrentUser() user: RequestUser, @Body() dto: PostPayrollRunDto) {
    return this.runService.enqueue(user, dto);
  }

  @Get('runs')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'The recent runs, newest first (up to 50).' })
  @ApiOkResponse({ type: [PayrollRunView] })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  list(@CurrentUser() user: RequestUser) {
    return this.runService.list(user);
  }

  @Get('runs/:runId')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'One run: the polled status (queued → running → completed | failed, failed terminal and retryable) and, once completed, the run summary — the money it paid (net, gross, deductions), skips, warnings, recoveries.',
  })
  @ApiOkResponse({ type: PayrollRunView })
  @ApiResponse({
    status: 404,
    description: 'No run with that id in the company',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  status(
    @CurrentUser() user: RequestUser,
    @Param('runId', ParseUUIDPipe) runId: string,
  ) {
    return this.runService.status(user, runId);
  }

  @Post('runs/:runId/approve')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "The company owner approves the month's latest completed run (28-19). Required before the owner can lock. Idempotent. An owner's own run is approved as it completes; any re-run is unapproved again.",
  })
  @ApiOkResponse({ type: PayrollRunView })
  @ApiResponse({
    status: 403,
    description:
      'Not the company owner (PAYROLL_OWNER_ONLY), or not a company admin',
  })
  @ApiResponse({
    status: 404,
    description: 'No run with that id in the company',
  })
  @ApiResponse({
    status: 409,
    description:
      'Not approvable now: a run is in flight, extra payments are staged, the divisor changed, the month is locked or not the salary month, or this is not the latest run (PAYROLL_RUN_STALE)',
  })
  async approve(
    @CurrentUser() user: RequestUser,
    @Param('runId', ParseUUIDPipe) runId: string,
  ) {
    await this.approveService.approve(user, runId);
    return this.runService.status(user, runId);
  }

  @Put('employees/:userId/run-override')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Replace one computed amount (PF employee share or TDS) for one employee and one salary period, behind the employer-liability acknowledgment. Survives unlocked re-runs; immutable after lock (the lock story).',
  })
  @ApiOkResponse({ type: PayrollRunOverrideView })
  @ApiResponse({
    status: 422,
    description:
      'A missing acknowledgment, a bad field, or an invented month/amount',
  })
  @ApiResponse({
    status: 404,
    description: 'No member with that id in the company',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  saveOverride(
    @CurrentUser() user: RequestUser,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: PutPayrollRunOverrideDto,
  ) {
    return this.overrideService.save(user, userId, dto);
  }

  @Get('run-overrides')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "The month's statutory overrides with each employee's name — the review list, and (with ?userId=&field=) the dialog's one-selection check.",
  })
  @ApiOkResponse({ type: PayrollRunOverrideListView })
  @ApiResponse({ status: 422, description: 'month must be YYYY-MM' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  listOverrides(
    @CurrentUser() user: RequestUser,
    @Query('month') month: string,
    @Query('userId') userId?: string,
    @Query('field') field?: string,
  ) {
    return this.overrideService.list(user, month, {
      userId: userId === undefined || userId === '' ? undefined : userId,
      field: field === undefined || field === '' ? undefined : field,
    });
  }

  @Delete('employees/:userId/run-override')
  @Can('payroll.config')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Remove one month override, so the calculation returns to the company rule. Idempotent; refused after the month is locked.',
  })
  @ApiResponse({ status: 204, description: 'Cleared (or already absent)' })
  @ApiResponse({ status: 409, description: 'The month is locked' })
  @ApiResponse({ status: 404, description: 'No member with that id' })
  @ApiResponse({ status: 422, description: 'A bad month or field' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  async clearOverride(
    @CurrentUser() user: RequestUser,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Query('month') month: string,
    @Query('field') field: string,
  ): Promise<void> {
    await this.overrideService.clear(user, userId, month, field);
  }
}
