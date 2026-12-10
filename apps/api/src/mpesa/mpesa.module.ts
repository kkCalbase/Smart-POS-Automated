import { Module } from "@nestjs/common";
import { MpesaController } from "./mpesa.controller.js";
import { MpesaService } from "./mpesa.service.js";

@Module({
  controllers: [MpesaController],
  providers: [MpesaService],
})
export class MpesaModule {}