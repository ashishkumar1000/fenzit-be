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
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Can } from '../common/decorators/can.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { IdempotencyInterceptor } from '../common/interceptors/idempotency.interceptor';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import {
  CreateOffCycleLineDto,
  OffCycleLineView,
  UpdateOffCycleLineDto,
} from './dto/payroll-offcycle.dto';
import { PayrollOffCycleService } from './payroll-offcycle.service';

/**
 * The extra-payments staging surface (CAP-10, story 23-9; salary-month add
 * since 28-7) — admin-only under `payroll.config` (no employee surface;
 * payslips carry the lines). POST carries the house IdempotencyInterceptor
 * and accepts only the current salary month (locked, run-in-progress and
 * employee gates refuse); PATCH re-targets a staged line (month, amount,
 * label, tag, employee — the wrong-employee and orphan remedies). A locked
 * month refuses with 409 PAYROLL_MONTH_LOCKED.
 */
@ApiTags('Payroll')
@ApiBearerAuth()
@Controller('payroll')
export class PayrollOffCycleController {
  constructor(private readonly offCycleService: PayrollOffCycleService) {}

  @Post('off-cycle-lines')
  @Can('payroll.config')
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(IdempotencyInterceptor)
  @ApiOperation({
    summary:
      'Stage one extra payment for one employee in the current salary month — a positive earning (bonus/arrear/correction) or a negative recovery (needs the employer-liability acknowledgment)',
  })
  @ApiResponse({ status: 201, description: 'The staged line' })
  @ApiResponse({
    status: 422,
    description:
      'Zero amount, unacknowledged negative, malformed month, no salary set up for the month, not an active employee, RECOVERY_MORE_THAN_PAY (a recovery bigger than the month’s pay), or the salary could not be worked out',
  })
  @ApiResponse({
    status: 409,
    description:
      'PAYROLL_MONTH_LOCKED, PAYROLL_NOT_SALARY_MONTH (only the current salary month takes extra payments), PAYROLL_RUN_IN_PROGRESS (a run for the month is queued or running), or DUPLICATE_RESOURCE (same reason for the same employee and month, in any letter case)',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  create(
    @CurrentUser() user: RequestUser,
    @Body() dto: CreateOffCycleLineDto,
  ): Promise<OffCycleLineView> {
    return this.offCycleService.create(user, dto);
  }

  @Get('off-cycle-lines')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "The company's off-cycle lines, newest first (optionally one month) — staged vs applied is visible here",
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
      'The line is applied, the edited amount is an unacknowledged negative, RECOVERY_MORE_THAN_PAY (the change would leave recoveries bigger than the month’s pay), or the salary could not be worked out',
  })
  @ApiResponse({
    status: 409,
    description:
      'The target month is locked (PAYROLL_MONTH_LOCKED), the (employee, month, label) already exists (DUPLICATE_RESOURCE), or the line was re-targeted concurrently (OFFCYCLE_LINE_CHANGED)',
  })
  @ApiResponse({ status: 404, description: 'The line is not in this company' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  update(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateOffCycleLineDto,
  ): Promise<OffCycleLineView> {
    return this.offCycleService.update(user, id, dto);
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
    description: 'The line is applied',
  })
  @ApiResponse({
    status: 409,
    description: 'PAYROLL_MONTH_LOCKED — the month is locked',
  })
  @ApiResponse({ status: 404, description: 'The line is not in this company' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  remove(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.offCycleService.remove(user, id);
  }
}
