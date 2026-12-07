import { Module } from "@nestjs/common";
import { StockModule } from "../stock/stock.module.js";
import { SalesController } from "./sales.controller.js";
import { SalesService } from "./sales.service.js";
import { ShiftsModule } from "../shifts/shifts.module.js";

@Module({
  imports: [StockModule, ShiftsModule], // sales take stock off through the stock ledger
  controllers: [SalesController],
  providers: [SalesService],
})
export class SalesModule {}