import { type DynamicModule, Global, Module } from "@nestjs/common";
import { createDb, createPool } from "@kyapta/db";
import { CONFIG, DB, POOL, type Config } from "./config.js";
import { TenancyModule } from "./tenancy/tenancy.module.js";
import { AuthModule } from "./auth/auth.module.js";
import { BranchesController } from "./branches/branches.controller.js";
import { AuditController } from "./audit/audit.controller.js";
import { HealthController } from "./health/health.controller.js";
import { UsersModule } from "./users/users.module.js";
import { SettingsModule } from "./settings/settings.module.js";
import { ProductsModule } from "./products/products.module.js";
import { StockModule } from "./stock/stock.module.js";
import { SalesModule } from "./sales/sales.module.js";
import { ShiftsModule } from "./shifts/shifts.module.js";
import { RefundsModule } from "./refunds/refunds.module.js";
import { TillsModule } from "./tills/tills.module.js";
import { ReportsModule } from "./reports/reports.module.js";
import { MpesaModule } from "./mpesa/mpesa.module.js";
import { CustomersModule } from "./customers/customers.module.js";

@Global()
@Module({})
class CoreModule {
  static forConfig(config: Config): DynamicModule {
    const pool = createPool(config.DATABASE_URL);
    return {
      module: CoreModule,
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: POOL, useValue: pool },
        { provide: DB, useValue: createDb(pool) },
      ],
      exports: [CONFIG, POOL, DB],
    };
  }
}

@Module({})
export class AppModule {
  static forConfig(config: Config): DynamicModule {
    return {
      module: AppModule,
      imports: [CoreModule.forConfig(config), TenancyModule, AuthModule, UsersModule, SettingsModule, ProductsModule, StockModule, SalesModule, ShiftsModule, RefundsModule, TillsModule, ReportsModule, MpesaModule, CustomersModule],
      controllers: [HealthController, BranchesController, AuditController],
    };
  }
}