import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CompanyService } from './company.service';
import { CompanyLogoService } from './company-logo.service';
import { UpdateCompanyDto } from './dto/update-company.dto';
import { LogoUploadRequestDto } from './dto/logo-upload-request.dto';
import { ConfirmLogoDto } from './dto/confirm-logo.dto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Can } from '../common/decorators/can.decorator';
import { AnyMember } from '../common/decorators/any-member.decorator';
import type { RequestUser } from '../common/interfaces/request-user.interface';

@ApiTags('Company')
@ApiBearerAuth()
@Controller('company')
export class CompanyController {
  constructor(
    private readonly companyService: CompanyService,
    private readonly companyLogoService: CompanyLogoService,
  ) {}

  @Patch()
  @Can('company.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Owner only: update the company's GST number and business types. " +
      'Absent fields are left as they are.',
  })
  @ApiResponse({ status: 200, description: 'Updated company details' })
  @ApiResponse({ status: 401, description: 'Missing/invalid JWT' })
  @ApiResponse({ status: 403, description: 'Not the company owner' })
  @ApiResponse({
    status: 422,
    description: 'Invalid GSTIN or unknown business type',
  })
  updateCompany(
    @CurrentUser() user: RequestUser,
    @Body() dto: UpdateCompanyDto,
  ) {
    return this.companyService.updateCompany(user, dto);
  }

  @Post('logo/upload-url')
  @Can('company.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Step 1 of changing the company logo: get a short-lived link to upload ' +
      'it to. PNG or JPEG, 2 MB or smaller. Upload the file with a PUT to ' +
      '`uploadUrl` using the same Content-Type, then call PUT /company/logo.',
  })
  @ApiResponse({
    status: 200,
    description: '{ uploadUrl, key, expiresAt, maxBytes }',
  })
  @ApiResponse({ status: 401, description: 'Missing/invalid JWT' })
  @ApiResponse({ status: 403, description: 'Not the company owner' })
  @ApiResponse({
    status: 422,
    description: 'Unsupported type or size over 2 MB',
  })
  requestLogoUpload(
    @CurrentUser() user: RequestUser,
    @Body() dto: LogoUploadRequestDto,
  ) {
    return this.companyLogoService.requestUpload(user, dto);
  }

  @Put('logo')
  @Can('company.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Step 2 of changing the company logo: confirm the upload finished. The ' +
      'image is checked (owner, type, size, real file bytes) before it is ' +
      'saved. Returns the company.',
  })
  @ApiResponse({ status: 200, description: 'Updated company details' })
  @ApiResponse({ status: 401, description: 'Missing/invalid JWT' })
  @ApiResponse({ status: 403, description: 'Not the company owner' })
  @ApiResponse({ status: 404, description: 'No upload found at that key' })
  @ApiResponse({ status: 422, description: 'Wrong type or over 2 MB' })
  confirmLogo(@CurrentUser() user: RequestUser, @Body() dto: ConfirmLogoDto) {
    return this.companyLogoService.confirmUpload(user, dto.key);
  }

  @Delete('logo')
  @Can('company.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Remove the company logo. The console falls back to the Fenzit mark.',
  })
  @ApiResponse({ status: 200, description: 'Updated company details' })
  @ApiResponse({ status: 401, description: 'Missing/invalid JWT' })
  @ApiResponse({ status: 403, description: 'Not the company owner' })
  removeLogo(@CurrentUser() user: RequestUser) {
    return this.companyLogoService.remove(user);
  }
}

@ApiTags('Company')
@ApiBearerAuth()
@Controller('business-types')
export class BusinessTypesController {
  constructor(private readonly companyService: CompanyService) {}

  @Get()
  @AnyMember()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'List the business types a company can pick' })
  @ApiResponse({
    status: 200,
    description: '{ businessTypes: [{ code, label }] }',
  })
  @ApiResponse({ status: 401, description: 'Missing/invalid JWT' })
  listBusinessTypes() {
    return this.companyService.listBusinessTypes();
  }
}
