import { Module } from "@nestjs/common";
import { StockModule } from "../stock/stock.module.js";
import { ShiftsModule } from "../shifts/shifts.module.js";
import { RefundsController } from "./refunds.controller.js";
import { RefundsService } from "./refunds.service.js";

@Module({
  imports: [StockModule, ShiftsModule], // returned goods go back to stock; cash comes out of a drawer
  controllers: [RefundsController],
  providers: [RefundsService],
})
export class RefundsModule {}