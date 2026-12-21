import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { CacheModule } from '@nestjs/cache-manager';
import { JwtModule } from '@nestjs/jwt';
import * as Joi from 'joi';
import { HealthController } from './health/health.controller';
import { AppConfigModule } from './app-config/app-config.module';
import { AppModulesModule } from './app-modules/app-modules.module';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { PermissionsGuard } from './common/guards/permissions.guard';
import { SubscriptionExpiryGuard } from './common/guards/subscription-expiry.guard';
import { AdminConfigModule } from './admin-config/admin-config.module';
import { MembershipResolver } from './common/auth/membership-resolver';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { PlatformAuditInterceptor } from './common/interceptors/platform-audit.interceptor';
import { CorrelationInterceptor } from './common/correlation/correlation.interceptor';
import { AuthModule } from './auth/auth.module';
import { SkillsModule } from './skills/skills.module';
import { CustomersModule } from './customers/customers.module';
import { JobsModule } from './jobs/jobs.module';
import { JobReportsModule } from './job-reports/job-reports.module';
import { UsersModule } from './users/users.module';
import { CompanyModule } from './company/company.module';
import { StorageModule } from './storage/storage.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { SupabaseModule } from './supabase/supabase.module';
import { SyncModule } from './sync/sync.module';
import { PlacesModule } from './places/places.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ReportsModule } from './reports/reports.module';
import { AttendanceModule } from './attendance/attendance.module';
import { ContactRequestsModule } from './contact-requests/contact-requests.module';
import { AccountDeletionModule } from './account-deletion/account-deletion.module';
import { CountryCodesModule } from './country-codes/country-codes.module';
import { AdminModule } from './admin/admin.module';
import { MembersModule } from './members/members.module';
import { PushModule } from './push/push.module';
import { PayrollModule } from './payroll/payroll.module';
import { TelemetryShutdown } from './telemetry';

@Module({
  imports: [
    AppConfigModule,
    AppModulesModule,
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: Joi.object({
        NODE_ENV: Joi.string()
          .valid('development', 'production', 'test')
          .default('development'),
        PORT: Joi.number().default(3000),
        SUPABASE_URL: Joi.string().uri().required(),
        SUPABASE_ANON_KEY: Joi.string().required(),
        SUPABASE_JWT_SECRET: Joi.string().required(),
        SUPABASE_SERVICE_ROLE_KEY: Joi.string().required(),
        CLOUDFLARE_R2_ACCOUNT_ID: Joi.string().required(),
        CLOUDFLARE_R2_ACCESS_KEY: Joi.string().required(),
        CLOUDFLARE_R2_SECRET_KEY: Joi.string().required(),
        CLOUDFLARE_R2_BUCKET: Joi.string().required(),
        WORKER_WEBHOOK_SECRET: Joi.string().required(),
        // SMS delivery (PRD FR-BE3). Defaults per-environment in
        // auth.module's factory (msg91 in production, mock elsewhere); an
        // explicit msg91 REQUIRES the auth key at boot — a bad config flip
        // is a boot error, not a runtime login outage. DLT template IDs are
        // code constants (src/common/constants/sms-templates.ts), not env.
        SMS_DELIVERY_PROVIDER: Joi.string().valid('mock', 'msg91').optional(),
        MSG91_AUTH_KEY: Joi.string()
          .when('SMS_DELIVERY_PROVIDER', {
            is: 'msg91',
            then: Joi.string().required(),
          })
          .optional(),
        // Invite SMS (story 21-1): secret key for the keyed hash that counts
        // invite SMS per phone number (the 5-per-hour cap). Required in
        // production so a missing key stops boot. Never logged, never in code.
        INVITE_SMS_HASH_KEY: Joi.string()
          .min(32)
          .when('NODE_ENV', { is: 'production', then: Joi.required() })
          .optional(),
        // Unused by MockPlacesProvider today — required now so boot-time
        // validation and the env contract are already in place for the
        // deferred GooglePlacesProvider (see places module).
        GOOGLE_PLACES_API_KEY: Joi.string().required(),
        // Optional max client-reported attachment size in bytes (default 50 MB
        // in AttachmentsService). Must stay <= INT max (2,147,483,647).
        MAX_ATTACHMENT_SIZE_BYTES: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .optional(),
        // Optional places rate-limit budgets (defaults live in places.service.ts,
        // exported as RATE_LIMIT_* / RESOLVE_RATE_LIMIT_*). Tune per environment
        // without a redeploy.
        PLACES_AUTOSUGGEST_RATE_LIMIT_WINDOW_SECONDS: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .optional(),
        PLACES_AUTOSUGGEST_RATE_LIMIT_MAX: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .optional(),
        PLACES_RESOLVE_RATE_LIMIT_WINDOW_SECONDS: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .optional(),
        PLACES_RESOLVE_RATE_LIMIT_MAX: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .optional(),
        // Reverse-geocode budgets (Story 15-4's map-picker pin row).
        PLACES_REVERSE_RATE_LIMIT_WINDOW_SECONDS: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .optional(),
        PLACES_REVERSE_RATE_LIMIT_MAX: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .optional(),
        // Bulk-import forward-geocode budget (staff, per user; CAP-3).
        PLACES_GEOCODE_RATE_LIMIT_WINDOW_SECONDS: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .optional(),
        PLACES_GEOCODE_RATE_LIMIT_MAX: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .optional(),
        // Report module (Epic 12). Presign TTL drives the status endpoint's
        // download links today; the poll interval, job cap and attempt cap
        // are consumed by the generation worker (story 12-3).
        REPORT_PRESIGN_TTL_SECONDS: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .default(600),
        REPORT_POLL_INTERVAL_SECONDS: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .default(5),
        REPORT_MAX_JOBS: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .default(5000),
        // Employee-day oversize guard for the attendance report (pipeline default 25_000).
        REPORT_MAX_ATTENDANCE_ROWS: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .default(25000),
        REPORT_MAX_ATTEMPTS: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .default(3),
        // Worker lease (crash recovery window) + render concurrency (NFR-1
        // caps concurrency at 1 by default — head-of-line blocking accepted
        // at v1 scale). Consumed by report-worker.ts.
        REPORT_LEASE_SECONDS: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .default(300),
        REPORT_WORKER_CONCURRENCY: Joi.number()
          .integer()
          .positive()
          .max(100)
          .default(1),
        // Push delivery (SPEC-firebase-integration, CAP-1/2). Default noop:
        // pushes stay OFF in every environment until the FCM sender service
        // account is mounted and the var is flipped explicitly (staged
        // rollout — the backend deploys before any app build that sends
        // tokens). An explicit fcm REQUIRES GOOGLE_APPLICATION_CREDENTIALS
        // at boot — a bad flip is a boot error, never a runtime push outage.
        PUSH_DELIVERY_PROVIDER: Joi.string().valid('noop', 'fcm').optional(),
        GOOGLE_APPLICATION_CREDENTIALS: Joi.string()
          .when('PUSH_DELIVERY_PROVIDER', {
            is: 'fcm',
            then: Joi.string().required(),
          })
          .optional(),
        PUSH_SWEEP_INTERVAL_SECONDS: Joi.number()
          .integer()
          .positive()
          .max(2147483)
          .default(5),
        // Play Console dashboard (epic 28). The dashboard's own service
        // account JSON (inline), never CI's PLAY_SERVICE_ACCOUNT_JSON. Unset =
        // the Play cards show "not connected" and the min-version guard 502s.
        GOOGLE_CONSOLE_CREDENTIALS: Joi.string().optional(),
        // The nightly Play snapshot/reviews sync (play-sync.config.ts). Off unless set to true.
        PLAY_SYNC_ENABLED: Joi.boolean().default(false),
        PUSH_MAX_AGE_MINUTES: Joi.number()
          .integer()
          .positive()
          .max(2147483647)
          .default(15),
      }),
      validationOptions: {
        abortEarly: false,
      },
    }),
    CacheModule.register({
      isGlobal: true,
      ttl: 300,
    }),
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: process.env['SUPABASE_JWT_SECRET'],
        // No expiresIn (and thus no `exp` claim) so tokens never expire.
        // Interim measure until refresh tokens are implemented; only way to
        // invalidate tokens right now is rotating SUPABASE_JWT_SECRET.
        signOptions: {},
      }),
      global: true,
    }),
    SupabaseModule,
    AuthModule,
    SkillsModule,
    CustomersModule,
    JobsModule,
    JobReportsModule,
    UsersModule,
    CompanyModule,
    StorageModule,
    WebhooksModule,
    SyncModule,
    PlacesModule,
    NotificationsModule,
    ReportsModule,
    AttendanceModule,
    ContactRequestsModule,
    AccountDeletionModule,
    CountryCodesModule,
    AdminModule,
    MembersModule,
    PushModule,
    PayrollModule,
    AdminConfigModule,
  ],
  controllers: [HealthController],
  providers: [
    // Flushes the last metrics batch to Grafana after the HTTP server
    // closes on SIGTERM (Nest onApplicationShutdown lifecycle).
    TelemetryShutdown,
    // Reads the caller's company and role per request (JwtAuthGuard).
    MembershipResolver,
    {
      provide: APP_FILTER,
      useClass: GlobalExceptionFilter,
    },
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: PermissionsGuard,
    },
    {
      // After JwtAuthGuard and PermissionsGuard: an owner's write in an expired
      // company gets 402 SUBSCRIPTION_EXPIRED (CAP-2).
      provide: APP_GUARD,
      useClass: SubscriptionExpiryGuard,
    },
    {
      // First interceptor: validates/generates the correlation context so
      // LoggingInterceptor (and every logger call downstream) sees it.
      provide: APP_INTERCEPTOR,
      useClass: CorrelationInterceptor,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: LoggingInterceptor,
    },
    {
      // Records every platform-admin write in the audit log (roles spec 13, 42).
      provide: APP_INTERCEPTOR,
      useClass: PlatformAuditInterceptor,
    },
  ],
})
export class AppModule {}
