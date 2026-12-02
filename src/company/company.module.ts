import { Module } from '@nestjs/common';
import { SupabaseModule } from '../supabase/supabase.module';
import { StorageModule } from '../storage/storage.module';
import { CompanyService } from './company.service';
import { CompanyLogoService } from './company-logo.service';
import {
  BusinessTypesController,
  CompanyController,
} from './company.controller';

@Module({
  imports: [SupabaseModule, StorageModule],
  controllers: [CompanyController, BusinessTypesController],
  providers: [CompanyService, CompanyLogoService],
  exports: [CompanyService],
})
export class CompanyModule {}
