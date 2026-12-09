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
  DeductionHeadView,
  PatchDeductionHeadDto,
  PutDeductionHeadDto,
  PutHeadDeactivateDto,
} from './dto/payroll-deductions.dto';
import { DeductionHeadsService } from './deduction-heads.service';

/**
 * The company's deduction heads (CAP-6): flat or percentage heads with an
 * admin-picked basis, effective-dated per month-start. Company-admin only
 * (`payroll.config`). Plain table writes, no database functions; one audit
 * entry per mutation.
 */
@ApiTags('Payroll')
@ApiBearerAuth()
@Controller('payroll/deduction-heads')
export class PayrollHeadsController {
  constructor(private readonly headsService: DeductionHeadsService) {}

  @Get()
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Every dated head revision, oldest date first within each name — the run engine applies each month's resolved heads (flat amounts; percentages of the earned basis)",
  })
  @ApiOkResponse({ type: [DeductionHeadView] })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  list(@CurrentUser() user: RequestUser) {
    return this.headsService.list(user);
  }

  @Post()
  @Can('payroll.config')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Save one dated head revision (create, or replace the same name+date revision). Percentage heads need a basis — the earned basic or the post-LOP gross they apply to; flat heads carry no basis. Percentage heads compute on the EARNED basis amount for the period.',
  })
  @ApiCreatedResponse({
    type: DeductionHeadView,
    description: 'The saved revision',
  })
  @ApiResponse({
    status: 422,
    description:
      'A validation failure — a percentage without a basis, a basis on a flat head, an out-of-range percentage, or an invented date',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  save(@CurrentUser() user: RequestUser, @Body() dto: PutDeductionHeadDto) {
    return this.headsService.save(user, dto);
  }

  @Put(':headId')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Edit one saved revision in place — its kind, amount and basis. The name and the effective date identify the revision and do not move; a save with a new date is how a revision is added.',
  })
  @ApiOkResponse({ type: DeductionHeadView })
  @ApiResponse({
    status: 422,
    description:
      'A validation failure — a percentage without a basis, a basis on a flat head, or an out-of-range amount',
  })
  @ApiResponse({
    status: 404,
    description: 'No head with that id in the company',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  update(
    @CurrentUser() user: RequestUser,
    @Param('headId', ParseUUIDPipe) headId: string,
    @Body() dto: PatchDeductionHeadDto,
  ) {
    return this.headsService.update(user, headId, dto);
  }

  @Put(':headId/resume')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Put a retired revision back into effect for the months it governs. Resuming an already active revision answers it unchanged.',
  })
  @ApiOkResponse({ type: DeductionHeadView })
  @ApiResponse({
    status: 404,
    description: 'No head with that id in the company',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  resume(
    @CurrentUser() user: RequestUser,
    @Param('headId', ParseUUIDPipe) headId: string,
  ) {
    return this.headsService.resume(user, headId);
  }

  @Delete(':headId')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Delete one dated revision for good (?confirm=true is required). Settled payslips keep the amounts they stored; an older revision of the same name governs again from its own date.',
  })
  @ApiOkResponse({
    type: DeductionHeadView,
    description: 'The deleted revision',
  })
  @ApiResponse({
    status: 422,
    description: 'confirm is not true',
  })
  @ApiResponse({
    status: 404,
    description: 'No head with that id in the company',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  remove(
    @CurrentUser() user: RequestUser,
    @Param('headId', ParseUUIDPipe) headId: string,
    @Query('confirm') confirm: string | undefined,
  ) {
    return this.headsService.remove(user, headId, confirm === 'true');
  }

  @Put(':headId/deactivate')
  @Can('payroll.config')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Retire a head — it drops out of the months it governs. Resume puts it back, and a new dated revision of the same name is the other way forward.',
  })
  @ApiOkResponse({ type: DeductionHeadView })
  @ApiResponse({
    status: 404,
    description: 'No active head with that id in the company',
  })
  @ApiResponse({ status: 403, description: 'Not a company admin' })
  deactivate(
    @CurrentUser() user: RequestUser,
    @Param('headId', ParseUUIDPipe) headId: string,
    @Body() dto: PutHeadDeactivateDto,
  ) {
    return this.headsService.deactivate(user, headId, dto.confirm);
  }
}
