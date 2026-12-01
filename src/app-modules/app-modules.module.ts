import { Module } from '@nestjs/common';
import { PgModule } from '../common/pg/pg.module';
import { SupabaseModule } from '../supabase/supabase.module';
import { AppModulesController } from './app-modules.controller';
import { AppModulesService } from './app-modules.service';

/**
 * The employee app's components: the catalog, the company defaults, the
 * per-person overrides and the one resolver every enforcement point uses
 * (SPEC-employee-app-visibility). No stored procedure — reads use the view,
 * writes are plain SQL in one transaction.
 */
@Module({
  imports: [SupabaseModule, PgModule],
  controllers: [AppModulesController],
  providers: [AppModulesService],
  exports: [AppModulesService],
})
export class AppModulesModule {}
