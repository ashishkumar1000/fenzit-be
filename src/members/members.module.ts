import { Module } from '@nestjs/common';
import { PgModule } from '../common/pg/pg.module';
import { SupabaseModule } from '../supabase/supabase.module';
import { StorageModule } from '../storage/storage.module';
import { MembersController } from './members.controller';
import { MembersService } from './members.service';
import { EmployeeImportController } from './import/employee-import.controller';
import { EmployeeImportService } from './import/employee-import.service';
import { EmployeeImportCheckService } from './import/employee-import.check.service';
import { EmployeeImportCommitService } from './import/employee-import-commit.service';
import { EmployeeImportUndoService } from './import/employee-import-undo.service';
import { EmployeeImportErrorsService } from './import/employee-import-errors.service';
import { EmployeeImportHistoryService } from './import/employee-import-history.service';
import { IdempotencyInterceptor } from '../common/interceptors/idempotency.interceptor';
import { AttendanceModule } from '../attendance/attendance.module';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [
    SupabaseModule,
    PgModule,
    StorageModule,
    AttendanceModule,
    AuthModule,
  ],
  controllers: [MembersController, EmployeeImportController],
  providers: [
    MembersService,
    EmployeeImportService,
    EmployeeImportCheckService,
    EmployeeImportCommitService,
    EmployeeImportUndoService,
    EmployeeImportErrorsService,
    EmployeeImportHistoryService,
    IdempotencyInterceptor,
  ],
})
export class MembersModule {}
