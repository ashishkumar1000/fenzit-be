import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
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
  PayrollPfConfigView,
  PayrollPfExclusionsView,
  PayrollPfExclusionView,
  PutPayrollPfConfigDto,
  PutPayrollPfExclusionDto,
  TdsConfigView,
} from './dto/payroll-deductions.dto';
import { PayrollPfConfigService } from './pf-config.service';
import { PayrollPfExclusionService } from './pf-exclusion.service';
import { tdsConfigView } from './statutory';

/**
 * The statutory config surface: the tenant's PF-covered switch
 * (effective-dated), the per-employee PF exclusion for employees carrying
 * both numbers, and a read-only view of the FY 2026-27 TDS constants the
 * estimator uses.
 * Company-admin only (`payroll.config`). Plain table writes, no database
 * functions; one audit entry per mutation.
 */
@ApiTags('Payroll')
@ApiBearerAuth()
@Controller('payroll')
export class PayrollStatutoryController {
  constructor(
    private readonly pfConfigService: PayrollPfConfigService,
    private readonly pfExclusionService: PayrollPfExclusionService,
  ) {}

  @Get('pf-config')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "The company's dated PF-covered switch revisions, oldest first — an empty list means PF is off for everyone, and a covered month still deducts only for employees carrying both a PF account number and a UAN",
  })
  @ApiOkResponse({ type: [PayrollPfConfigView] })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  list(@CurrentUser() user: RequestUser) {
    return this.pfConfigService.list(user);
  }

  @Put('pf-config')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Save one dated PF-covered revision (create, or replace the same-date revision). The resolved month of a covered-on row is the first-coverage month; a re-run of an earlier month resolves that month as not covered.',
  })
  @ApiOkResponse({
    type: PayrollPfConfigView,
    description: 'The saved revision',
  })
  @ApiResponse({ status: 422, description: 'An invented date' })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  save(@CurrentUser() user: RequestUser, @Body() dto: PutPayrollPfConfigDto) {
    return this.pfConfigService.save(user, dto);
  }

  @Get('pf-exclusions')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "The company's PF exclusions (ids only) plus the active people who carry both a PF account number and a UAN and may be marked not covered; coverage itself still follows GET /payroll/pf-config",
  })
  @ApiOkResponse({ type: PayrollPfExclusionsView })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  listExclusions(@CurrentUser() user: RequestUser) {
    return this.pfExclusionService.list(user);
  }

  @Get('employees/:userId/pf-exclusion')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Whether an employee is marked not covered by PF (false when no row exists — PF is deducted by default for employees with both numbers)',
  })
  @ApiOkResponse({ type: PayrollPfExclusionView })
  @ApiResponse({
    status: 404,
    description: 'No member with that id in the company',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  readExclusion(
    @CurrentUser() user: RequestUser,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.pfExclusionService.read(user, userId);
  }

  @Put('employees/:userId/pf-exclusion')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Mark an employee not covered by PF. Only an employee carrying both a PF account number and a UAN may be stopped; anyone missing a number is never deducted, so the write is refused.',
  })
  @ApiOkResponse({ type: PayrollPfExclusionView })
  @ApiResponse({
    status: 422,
    description:
      'The employee is missing a PF account number or a UAN, so PF is never deducted — there is nothing to stop',
  })
  @ApiResponse({
    status: 404,
    description: 'No member with that id in the company',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  saveExclusion(
    @CurrentUser() user: RequestUser,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: PutPayrollPfExclusionDto,
  ) {
    return this.pfExclusionService.save(user, userId, dto);
  }

  @Get('tds-config')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'The FY 2026-27 statutory TDS constants (new-regime slabs, ₹75,000 standard deduction, the resident-only s.157 rebate, 4% cess) — read-only; the estimator uses exactly these',
  })
  @ApiOkResponse({ type: TdsConfigView })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  tdsConfig() {
    return tdsConfigView();
  }
}
