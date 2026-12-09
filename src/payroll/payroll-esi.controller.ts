import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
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
  PayrollEsiConfigListView,
  PayrollEsiConfigView,
  PayrollEsiExclusionsView,
  PayrollEsiExclusionView,
  PutPayrollEsiConfigDto,
  PutPayrollEsiExclusionDto,
} from './dto/payroll-esi.dto';
import { PayrollEsiConfigService } from './esi-config.service';
import { PayrollEsiExclusionService } from './esi-exclusion.service';
import { PayrollEsiMcExportService } from './esi-mc-export.service';

/**
 * The ESI configuration surface: the tenant's dated ESI rules plus the
 * per-employee exclusion. Company-admin only (`payroll.config`). Plain table
 * writes, no database functions; one audit entry per mutation.
 */
@ApiTags('Payroll')
@ApiBearerAuth()
@Controller('payroll')
export class PayrollEsiController {
  constructor(
    private readonly configService: PayrollEsiConfigService,
    private readonly exclusionService: PayrollEsiExclusionService,
    private readonly mcExportService: PayrollEsiMcExportService,
  ) {}

  @Get('esi-config')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "The company's dated ESI revisions (oldest first) plus the government defaults the owner starts from. An empty list means ESI is off for everyone.",
  })
  @ApiOkResponse({ type: PayrollEsiConfigListView })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  list(@CurrentUser() user: RequestUser) {
    return this.configService.list(user);
  }

  @Put('esi-config')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Save one dated ESI revision — the switch and every rule (create, or replace the same-date revision). To reset to the government defaults, save a new dated revision with those values.',
  })
  @ApiOkResponse({ type: PayrollEsiConfigView })
  @ApiResponse({ status: 422, description: 'An invalid date, rate or amount' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  save(@CurrentUser() user: RequestUser, @Body() dto: PutPayrollEsiConfigDto) {
    return this.configService.save(user, dto);
  }

  @Get('esi-exclusions')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "The company's ESI exclusions (ids only) plus the active people with and without an ESI number",
  })
  @ApiOkResponse({ type: PayrollEsiExclusionsView })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  listExclusions(@CurrentUser() user: RequestUser) {
    return this.exclusionService.list(user);
  }

  @Get('employees/:userId/esi-exclusion')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Whether an employee is marked not covered by ESI (false when no row exists)',
  })
  @ApiOkResponse({ type: PayrollEsiExclusionView })
  @ApiResponse({ status: 404, description: 'No member with that id' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  readExclusion(
    @CurrentUser() user: RequestUser,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.exclusionService.read(user, userId);
  }

  @Put('employees/:userId/esi-exclusion')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Mark an employee not covered by ESI. Only an employee with an ESI number may be stopped; anyone else is never deducted, so the write is refused.',
  })
  @ApiOkResponse({ type: PayrollEsiExclusionView })
  @ApiResponse({
    status: 422,
    description: 'The employee has no ESI number — nothing to stop',
  })
  @ApiResponse({ status: 404, description: 'No member with that id' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  saveExclusion(
    @CurrentUser() user: RequestUser,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: PutPayrollEsiExclusionDto,
  ) {
    return this.exclusionService.save(user, userId, dto);
  }

  @Get('esi/mc-export')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Download the month's ESIC monthly-contribution upload sheet (.xls, six text columns) built from the payslip snapshots. Left-out people come back in the x-esi-mc-warnings header (URI-encoded JSON list); x-esi-mc-rows is the row count.",
  })
  @ApiResponse({ status: 200, description: 'The .xls file (binary)' })
  @ApiResponse({ status: 404, description: 'No payslips for that month' })
  @ApiResponse({
    status: 422,
    description: 'Bad month, or nobody insured under ESI that month',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  async mcExport(
    @CurrentUser() user: RequestUser,
    @Query('month') month: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const out = await this.mcExportService.build(user, month);
    reply
      .type('application/vnd.ms-excel')
      .header('content-disposition', `attachment; filename="${out.filename}"`)
      .header('cache-control', 'no-store')
      .header('x-esi-mc-rows', String(out.rows))
      .header(
        'x-esi-mc-warnings',
        encodeURIComponent(JSON.stringify(out.warnings)),
      )
      .send(out.file);
  }
}
