import { Module } from "@nestjs/common";
import { ShiftsModule } from "../shifts/shifts.module.js";
import { CustomersController } from "./customers.controller.js";
import { CustomersService } from "./customers.service.js";

@Module({
  imports: [ShiftsModule], // cash paid off an account goes into the receiver's open drawer
  controllers: [CustomersController],
  providers: [CustomersService],
})
export class CustomersModule {}