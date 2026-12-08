import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { TillsController } from "./tills.controller.js";
import { TillsService } from "./tills.service.js";

@Module({
  imports: [AuthModule], // PIN checking and the staff list live with sign-in
  controllers: [TillsController],
  providers: [TillsService],
})
export class TillsModule {}