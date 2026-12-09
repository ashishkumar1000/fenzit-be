import { Controller, Get, HttpCode, HttpStatus, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Can } from '../common/decorators/can.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { RequestUser } from '../common/interfaces/request-user.interface';
import { SalaryRevisionReportView } from './dto/salary-revisions.dto';
import { SalaryRevisionsService } from './salary-revisions.service';

/**
 * The company-wide salary revision report (CAP-2), beside the per-employee
 * structures surface. Company-admin only (`payroll.config`); read-only.
 */
@ApiTags('Payroll')
@ApiBearerAuth()
@Controller('payroll')
export class PayrollRevisionsController {
  constructor(private readonly revisionsService: SalaryRevisionsService) {}

  @Get('salary-revisions')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Every salary revision that starts in a month, with the monthly gross it brings and the revision it replaces',
  })
  @ApiQuery({
    name: 'month',
    required: false,
    example: '2026-12',
    description:
      "The month whose dated revisions are listed. Defaults to the company's current month (its timezone).",
  })
  @ApiOkResponse({ type: SalaryRevisionReportView })
  @ApiResponse({ status: 422, description: 'month must be YYYY-MM' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  report(
    @CurrentUser() user: RequestUser,
    @Query('month') month?: string,
  ): Promise<SalaryRevisionReportView> {
    return this.revisionsService.report(user, month);
  }
}
