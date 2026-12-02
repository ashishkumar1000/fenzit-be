import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Query,
  Post,
  Req,
  Res,
  UnprocessableEntityException,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Can } from '../../common/decorators/can.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AllowExpiredSubscription } from '../../common/decorators/allow-expired-subscription.decorator';
import { ErrorCode } from '../../common/enums/error-code.enum';
import type { RequestUser } from '../../common/interfaces/request-user.interface';
import { XLSX_MIME } from '../../common/xlsx-body-parser';
import { EmployeeImportService } from './employee-import.service';
import { EmployeeImportCheckService } from './employee-import.check.service';
import { EmployeeImportCommitService } from './employee-import-commit.service';
import { EmployeeImportUndoService } from './employee-import-undo.service';
import { EmployeeImportErrorsService } from './employee-import-errors.service';
import { EmployeeImportHistoryService } from './employee-import-history.service';
import { ErrorRowsDto } from './dto/error-rows.dto';
import {
  FAILED_ROWS_FILENAME,
  FAILED_ROWS_MIME,
} from './employee-import-failed-rows';
import { ERROR_ROWS_FILENAME } from './employee-import-error-rows';
import { CommitImportDto } from './dto/commit-import.dto';
import { IdempotencyInterceptor } from '../../common/interceptors/idempotency.interceptor';
import { CLIENT_CHANNEL_HEADER } from '../../common/sms/dev-client-channel';
import { ValidateImportDto } from './dto/validate-import.dto';
import { ImportFileError } from './employee-import.parse';
import {
  EMPLOYEE_TEMPLATE_FILENAME,
  EMPLOYEE_TEMPLATE_MIME,
} from './employee-import.template';

/**
 * Employee bulk import (epic: employee-bulk-import). Company admin only:
 * `member.employment` is granted to the company admin of this company and to
 * nobody else (platform staff and viewers get 403).
 */
@ApiTags('Members')
@ApiBearerAuth()
@Controller('members/import')
export class EmployeeImportController {
  constructor(
    private readonly importService: EmployeeImportService,
    private readonly checkService: EmployeeImportCheckService,
    private readonly commitService: EmployeeImportCommitService,
    private readonly undoService: EmployeeImportUndoService,
    private readonly errorsService: EmployeeImportErrorsService,
    private readonly historyService: EmployeeImportHistoryService,
  ) {}

  @Get('template')
  @Can('member.employment')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Download the employee import template (.xlsx) for this company, with its live offices and skills',
  })
  @ApiResponse({ status: 200, description: 'The .xlsx file (binary)' })
  @ApiResponse({ status: 401, description: 'Missing/invalid JWT' })
  @ApiResponse({
    status: 403,
    description: 'Not a company admin of this company',
  })
  async downloadTemplate(
    @CurrentUser() user: RequestUser,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const file = await this.importService.buildTemplate(user);
    reply
      .type(EMPLOYEE_TEMPLATE_MIME)
      .header(
        'content-disposition',
        `attachment; filename="${EMPLOYEE_TEMPLATE_FILENAME}"`,
      )
      .send(file);
  }

  @Post('parse')
  @Can('member.employment')
  @AllowExpiredSubscription()
  @HttpCode(HttpStatus.OK)
  @ApiBody({ description: 'The filled .xlsx (or .csv) file as the raw body' })
  @ApiOperation({
    summary:
      'Read the filled file and check every row. Nothing is saved. Returns the rows and their issues.',
  })
  @ApiResponse({
    status: 200,
    description: '{ rows, ignoredColumns, results, counts }',
  })
  @ApiResponse({
    status: 400,
    description: 'VALIDATION_ERROR — file-level problem (message names it)',
  })
  @ApiResponse({
    status: 429,
    description: 'RATE_LIMIT_EXCEEDED — too many checks a minute',
  })
  async parse(
    @CurrentUser() user: RequestUser,
    @Req() request: FastifyRequest,
  ) {
    const file = request.body;
    const contentType = String(request.headers['content-type'] ?? '');
    if (!(file instanceof Buffer) || file.length === 0) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'Please upload the completed Excel or CSV file.',
      });
    }
    if (
      !contentType.startsWith(XLSX_MIME) &&
      !contentType.startsWith('text/csv')
    ) {
      throw new BadRequestException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message: 'Please upload the Excel template or a CSV file.',
      });
    }
    try {
      const out = await this.checkService.parseAndValidate(
        user,
        file,
        contentType,
      );
      return {
        rows: out.rows,
        ignoredColumns: out.ignoredColumns,
        results: out.results,
        counts: out.counts,
      };
    } catch (err) {
      if (err instanceof ImportFileError) {
        throw new BadRequestException({
          error_code: ErrorCode.VALIDATION_ERROR,
          message: err.message,
          code: err.code,
        });
      }
      throw err;
    }
  }

  @Post('validate')
  @Can('member.employment')
  @AllowExpiredSubscription()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Check the rows the review screen holds (after fixes). Nothing is saved.',
  })
  @ApiResponse({ status: 200, description: '{ results, counts }' })
  @ApiResponse({
    status: 429,
    description: 'RATE_LIMIT_EXCEEDED — too many checks a minute',
  })
  validate(@CurrentUser() user: RequestUser, @Body() dto: ValidateImportDto) {
    return this.checkService.validateRows(user, dto.rows);
  }

  @Post('commit')
  @Can('member.employment')
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary:
      'Start the import: store the batch and run it in the background. Returns 202 with the batch id.',
  })
  @ApiResponse({
    status: 202,
    description: '{ batchId, total, pending, skipped }',
  })
  @ApiResponse({
    status: 409,
    description: 'IMPORT_ALREADY_RUNNING — another import is running',
  })
  @ApiResponse({
    status: 422,
    description: 'VALIDATION_ERROR — X-Idempotency-Key missing',
  })
  @ApiResponse({
    status: 422,
    description: 'IDEMPOTENCY_KEY_REUSED — the same key with different data',
  })
  commit(
    @CurrentUser() user: RequestUser,
    @Headers('x-idempotency-key') idempotencyKey: string | undefined,
    @Body() dto: CommitImportDto,
    // Captured here because the run starts after the 202: the background
    // runner has no request to read the header from (spec-dev-client-sms-skip).
    @Headers(CLIENT_CHANNEL_HEADER) clientChannel: string | undefined,
  ) {
    if (!idempotencyKey) {
      throw new UnprocessableEntityException({
        error_code: ErrorCode.VALIDATION_ERROR,
        message:
          'Something is wrong with this request. Please update the app and try again.',
      });
    }
    return this.commitService.start(user, dto, idempotencyKey, clientChannel);
  }

  @Post('error-rows')
  @Can('member.employment')
  @AllowExpiredSubscription()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'The rows still in error as an .xlsx, with an Issue column. Re-validated on the server. Nothing is saved.',
  })
  @ApiResponse({ status: 200, description: 'The error-rows .xlsx (binary)' })
  async errorRows(
    @CurrentUser() user: RequestUser,
    @Body() dto: ErrorRowsDto,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const file = await this.errorsService.errorRowsFile(user, dto.rows);
    reply
      .type(EMPLOYEE_TEMPLATE_MIME)
      .header(
        'content-disposition',
        `attachment; filename="${ERROR_ROWS_FILENAME}"`,
      )
      .send(file);
  }

  @Get('batches')
  @Can('member.employment')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Import history for this company, newest first. Cursor-paged.',
  })
  history(
    @CurrentUser() user: RequestUser,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.historyService.list(user, cursor ?? null, limit);
  }

  @Get('batches/:id/failed-rows.xlsx')
  @Can('member.employment')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'The rows of one batch that did not import, failed or skipped (row, name, issue). Not an upload template.',
  })
  @ApiResponse({ status: 200, description: 'The failed-rows .xlsx (binary)' })
  @ApiResponse({
    status: 404,
    description: "No failed or skipped rows, or another company's batch",
  })
  async failedRows(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const file = await this.historyService.failedRowsFile(user, id);
    reply
      .type(FAILED_ROWS_MIME)
      .header(
        'content-disposition',
        `attachment; filename="${FAILED_ROWS_FILENAME}"`,
      )
      .send(file);
  }

  @Post('batches/:id/undo')
  @Can('member.employment')
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Undo an import: remove the people it added, if none of them is in use. All or nothing.',
  })
  @ApiResponse({ status: 200, description: '{ batchId, removed }' })
  @ApiResponse({
    status: 409,
    description:
      'IMPORT_UNDO_BLOCKED (names the blockers) or IMPORT_ALREADY_UNDONE',
  })
  undo(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.undoService.undo(user, id);
  }

  @Get('batches/:id')
  @Can('member.employment')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'One import batch: counts, status and each row outcome. Tenant-scoped.',
  })
  @ApiResponse({ status: 200, description: 'The batch and its rows' })
  @ApiResponse({
    status: 404,
    description: "Not found, or another company's batch",
  })
  status(
    @CurrentUser() user: RequestUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.commitService.status(user, id);
  }
}
