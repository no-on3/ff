import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AccountsModule } from './accounts/accounts.module';
import { AdminModule } from './admin/admin.module';
import { ApiKeysModule } from './api-keys/api-keys.module';
import { AuditModule } from './audit/audit.module';
import { AuthGuard } from './auth/auth.guard';
import { LoginController } from './auth/login.controller';
import { TokenVerifier } from './auth/token-verifier';
import { BucketEventsModule } from './bucket-events/bucket-events.module';
import { ApiExceptionFilter } from './common/api-exception.filter';
import { RequestIdInterceptor } from './common/request-context';
import configuration, { DatabaseSettings, LogFormat } from './config/configuration';
import { backendDataSourceOptions } from './database/database.options';
import { CachesModule } from './caches/caches.module';
import { EmailModule } from './email/email.module';
import { DatabasesModule } from './databases/databases.module';
import { EventSourcesModule } from './event-sources/event-sources.module';
import { FunctionsModule } from './functions/functions.module';
import { FunctionUrlsModule } from './function-urls/function-urls.module';
import { LambdaModule } from './lambda/lambda.module';
import { HealthController } from './health/health.controller';
import { MetricsModule } from './metrics/metrics.module';
import { NotificationsModule } from './notifications/notifications.module';
import { AlarmsModule } from './alarms/alarms.module';
import { MonitoringModule } from './monitoring/monitoring.module';
import { ObjectStoreModule } from './object-store/object-store.module';
import { PackagesModule } from './packages/packages.module';
import { PlansModule } from './plans/plans.module';
import { PlansService } from './plans/plans.service';
import { RateLimitGuard, rateLimitOptions } from './plans/rate-limits';
import { RetentionModule } from './retention/retention.module';
import { SchedulesModule } from './schedules/schedules.module';
import { StacksModule } from './stacks/stacks.module';
import { StorageModule } from './storage/storage.module';
import { TopicsModule } from './topics/topics.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) =>
        backendDataSourceOptions(configService.getOrThrow<DatabaseSettings>('database'), configService.getOrThrow<LogFormat>('logFormat')),
    }),
    // Per-account rate limits, sized by each account's plan (D5).
    ThrottlerModule.forRootAsync({
      imports: [PlansModule],
      inject: [PlansService, Reflector],
      useFactory: (plans: PlansService, reflector: Reflector) => rateLimitOptions(plans, reflector),
    }),
    AccountsModule,
    AdminModule,
    ApiKeysModule,
    AuditModule,
    BucketEventsModule,
    CachesModule,
    DatabasesModule,
    EmailModule,
    EventSourcesModule,
    FunctionsModule,
    FunctionUrlsModule,
    LambdaModule,
    MetricsModule,
    NotificationsModule,
    AlarmsModule,
    MonitoringModule,
    ObjectStoreModule,
    PackagesModule,
    PlansModule,
    RetentionModule,
    SchedulesModule,
    StacksModule,
    StorageModule,
    TopicsModule,
  ],
  controllers: [HealthController, LoginController],
  providers: [
    // Every route needs a valid token unless it is @Public(), or development mode is on (D4).
    TokenVerifier,
    { provide: APP_GUARD, useClass: AuthGuard },
    // Then the rate limits, which count against the account the AuthGuard found: global guards run in this order.
    { provide: APP_GUARD, useClass: RateLimitGuard },
    // Every answer carries its request ID, and platform failures stay generic (D4).
    { provide: APP_INTERCEPTOR, useClass: RequestIdInterceptor },
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
  ],
})
export class AppModule {}
