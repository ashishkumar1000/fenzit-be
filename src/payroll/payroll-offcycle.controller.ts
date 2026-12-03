import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiExtraModels,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { Can } from '../common/decorators/can.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { IdempotencyInterceptor } from '../common/interceptors/idempotency.interceptor';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  CreateOffCycleLineDto,
  OffCycleLineView,
  RepeatedOffCycleLinesView,
  UpdateOffCycleLineDto,
} from './dto/payroll-offcycle.dto';
import { PayrollOffCycleService } from './payroll-offcycle.service';
import { PayrollOffCycleCancelService } from './offcycle-cancel.service';
import { PayrollOffCycleRepeatCancelService } from './offcycle-repeat-cancel.service';
import { PayrollOffCycleRepeatService } from './offcycle-repeat.service';
import { PayrollOffCycleUpdateService } from './offcycle-update.service';

/**
 * The extra-payments staging surface (CAP-10, story 23-9; salary-month add
 * since 28-7) — admin-only under `payroll.config` (no employee surface;
 * payslips carry the lines). POST carries the house IdempotencyInterceptor
 * and accepts only the current salary month (locked, run-in-progress and
 * employee gates refuse); PATCH re-targets a staged line (month, amount,
 * label, tag, employee — the wrong-employee and orphan remedies) and may
 * move only to the current salary month. A locked month refuses with 409
 * PAYROLL_MONTH_LOCKED; a run in progress refuses edit and cancel. POST can
 * repeat over 2 to 12 months (one staged line per month, one group id); the
 * group route cancels the remaining staged months.
 */
@ApiTags('Payroll')
@ApiBearerAuth()
@Controller('payroll')
export class PayrollOffCycleController {
  constructor(
    private readonly offCycleService: PayrollOffCycleService,
    private readonly updateService: PayrollOffCycleUpdateService,
    private readonly cancelService: PayrollOffCycleCancelService,
    private readonly repeatService: PayrollOffCycleRepeatService,
    private readonly repeatCancelService: PayrollOffCycleRepeatCancelService,
  ) {}

  @Post('off-cycle-lines')
  @Can('payroll.config')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(IdempotencyInterceptor)
  @ApiOperation({
    summary:
      'Stage one extra payment for one employee in the current salary month — a positive earning (bonus/arrear/correction) or a negative recovery (needs the employer-liability acknowledgment). With `repeatMonths`, stage it for 2 to 12 consecutive months (one independent line per month); only the first month must be the salary month.',
  })
  @ApiExtraModels(OffCycleLineView, RepeatedOffCycleLinesView)
  @ApiResponse({
    status: 201,
    description:
      'The staged line, or { lines } when `repeatMonths` is sent (one line per month)',
    schema: {
      oneOf: [
        { $ref: getSchemaPath(OffCycleLineView) },
        { $ref: getSchemaPath(RepeatedOffCycleLinesView) },
      ],
    },
  })
  @ApiResponse({
    status: 422,
    description:
      'Zero amount, unacknowledged negative, malformed month, no salary set up for the month, not an active employee, RECOVERY_MORE_THAN_PAY (a recovery bigger than that month’s pay — a repeat names the month), or the salary could not be worked out',
  })
  @ApiResponse({
    status: 409,
    description:
      'PAYROLL_MONTH_LOCKED (a repeat names a later locked month), PAYROLL_NOT_SALARY_MONTH (only the current salary month takes a single add), PAYROLL_RUN_IN_PROGRESS (a run for the month is queued or running), or DUPLICATE_RESOURCE (same reason for the same employee and month in any letter case; a repeat names the first offending month, or says “in one of these months” if the unique index wins a race)',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  create(
    @CurrentUser() user: RequestUser,
    @Body() dto: CreateOffCycleLineDto,
  ): Promise<OffCycleLineView | RepeatedOffCycleLinesView> {
    if (dto.repeatMonths === undefined || dto.repeatMonths === null) {
      return this.offCycleService.create(user, dto);
    }
    return this.repeatService.create(user, dto);
  }

  @Delete('off-cycle-lines/repeat-groups/:groupId')
  @Can('payroll.config')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Cancel the remaining months of a repeating extra payment — every month still Staged; months already paid stay',
  })
  @ApiResponse({ status: 204, description: 'Cancelled' })
  @ApiResponse({
    status: 422,
    description:
      'Nothing is left to cancel (every month is already on a payslip), or cancelling would leave recoveries above pay (RECOVERY_MORE_THAN_PAY)',
  })
  @ApiResponse({
    status: 409,
    description:
      'PAYROLL_MONTH_LOCKED — a staged month is locked; PAYROLL_RUN_IN_PROGRESS — a run is queued or running; OFFCYCLE_LINE_CHANGED — the repeat changed while cancelling',
  })
  @ApiResponse({
    status: 404,
    description:
      'No repeating extra payment with that id in your company (also answers 404 when a repeat DELETE is retried after it succeeded — treat it as already cancelled)',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  @ApiResponse({
    status: 500,
    description:
      'The change could not be saved. The audit row is written in the same transaction, so a failed audit rolls the cancel back.',
  })
  cancelRepeatGroup(
    @CurrentUser() user: RequestUser,
    @Param('groupId', ParseUUIDPipe) groupId: string,
  ): Promise<void> {
    return this.repeatCancelService.cancelGroup(user, groupId);
  }

  @Get('off-cycle-lines')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "The company's extra payments, newest first (optionally one month or one employee) — staged vs applied is visible here",
  })
  @ApiQuery({ name: 'month', required: false, example: '2026-12' })
  @ApiQuery({ name: 'membershipId', required: false, format: 'uuid' })
  @ApiResponse({
    status: 200,
    description:
      'The lines (possibly empty). With `month` the read is not capped; without it the newest 200. `membershipId` narrows to one employee of this company.',
  })
  @ApiResponse({ status: 400, description: 'membershipId is not a uuid' })
  list(
    @CurrentUser() user: RequestUser,
    @Query('month') month?: string,
    @Query('membershipId', new ParseUUIDPipe({ optional: true }))
    membershipId?: string,
  ): Promise<OffCycleLineView[]> {
    return this.offCycleService.list(user, month, membershipId);
  }

  @Patch('off-cycle-lines/:id')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Edit a STAGED line — re-target its month (the orphan remedy), fix the amount/label/tag, or move it to the right employee; applied lines are immutable',
  })
  @ApiResponse({ status: 200, description: 'The updated line' })
  @ApiResponse({
    status: 422,
    description:
      'Applied (plain copy naming the salary month) or a rule refusal (sign, acknowledgment, no structure, not an active employee, recovery more than pay)',
  })
  @ApiResponse({
    status: 409,
    description:
      'The target month is locked (PAYROLL_MONTH_LOCKED), a run for a month the edit touches is queued or running (PAYROLL_RUN_IN_PROGRESS), the (employee, month, reason) already exists (DUPLICATE_RESOURCE), the line was re-targeted concurrently (OFFCYCLE_LINE_CHANGED), or the month is not the salary month (PAYROLL_NOT_SALARY_MONTH)',
  })
  @ApiResponse({ status: 404, description: 'The line is not in this company' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  update(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateOffCycleLineDto,
  ): Promise<OffCycleLineView> {
    return this.updateService.update(user, id, dto);
  }

  @Delete('off-cycle-lines/:id')
  @Can('payroll.config')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Cancel a STAGED line (a staging made by mistake); applied lines are immutable and the month must still be unlocked',
  })
  @ApiResponse({ status: 204, description: 'Cancelled' })
  @ApiResponse({
    status: 422,
    description:
      'Applied, or cancelling would leave recoveries above pay (RECOVERY_MORE_THAN_PAY)',
  })
  @ApiResponse({
    status: 409,
    description:
      'PAYROLL_MONTH_LOCKED — the month is locked; PAYROLL_RUN_IN_PROGRESS — a run is queued or running; OFFCYCLE_LINE_CHANGED — the line was re-targeted concurrently',
  })
  @ApiResponse({ status: 404, description: 'The line is not in this company' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  @ApiResponse({
    status: 500,
    description:
      'The change could not be saved. The audit row is written in the same transaction, so a failed audit rolls the cancel back.',
  })
  remove(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.cancelService.remove(user, id);
  }
}
