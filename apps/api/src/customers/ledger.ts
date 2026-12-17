import { BadRequestException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { eq } from "drizzle-orm";
import { customerLedger, customers, type Tx } from "@kyapta/db";
import type { RequestContext } from "../common/context.js";

export type LedgerKind = "SALE" | "VOID" | "PAYMENT" | "REFUND" | "ADJUSTMENT";

export interface LedgerEntry {
  customerId: string;
  branchId: string;
  kind: LedgerKind;
  /** + the customer owes more, − they owe less */
  amountCents: number;
  saleId?: string | null;
  refundId?: string | null;
  number?: string | null;
  method?: "CASH" | "MPESA" | "CARD" | null;
  reference?: string | null;
  mpesaRequestId?: string | null;
  shiftId?: string | null;
  note?: string | null;
}

/** KES 3,550.00 */
export const kes = (c: number) => `KES ${(c / 100).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * Locks a customer for a change to what they owe. Everything that touches an account
 * takes this lock first, so two tills can never both spend the same credit, and the
 * balance on the customer always equals the sum of their ledger.
 */
export async function lockCustomer(tx: Tx, customerId: string) {
  const [c] = await tx.select().from(customers).where(eq(customers.id, customerId)).for("update");
  if (!c) throw new NotFoundException("Customer not found");
  return c;
}

/** Adds a line to the customer's account and moves their balance with it. Lock first. */
export async function postToAccount(tx: Tx, ctx: RequestContext, e: LedgerEntry) {
  const c = await lockCustomer(tx, e.customerId);
  const balanceAfter = c.balanceCents + e.amountCents;
  const [row] = await tx.insert(customerLedger).values({
    tenantId: ctx.tenantId, customerId: e.customerId, branchId: e.branchId, kind: e.kind,
    amountCents: e.amountCents, balanceAfter,
    saleId: e.saleId ?? null, refundId: e.refundId ?? null, number: e.number ?? null,
    method: e.method ?? null, reference: e.reference ?? null, mpesaRequestId: e.mpesaRequestId ?? null,
    shiftId: e.shiftId ?? null, note: e.note ?? null, createdBy: ctx.userId,
  }).returning({ id: customerLedger.id });
  await tx.update(customers).set({ balanceCents: balanceAfter, updatedAt: new Date() }).where(eq(customers.id, e.customerId));
  return { id: row!.id, balanceAfter };
}

/**
 * The till wants to put part of a sale on a customer's account: allowed only for
 * people with sales.credit, for an open account, and within the credit limit.
 */
export async function checkCredit(tx: Tx, ctx: RequestContext, customerId: string, amountCents: number) {
  if (!ctx.permissions.has("sales.credit")) throw new ForbiddenException("You do not have permission to sell on account");
  const c = await lockCustomer(tx, customerId);
  const refuse = (message: string) =>
    new BadRequestException({ message, issues: [{ path: "payments", message }] });
  if (!c.isActive) throw refuse(`${c.name}'s account is closed`);
  if (c.creditLimitCents === 0) throw refuse(`${c.name} has no credit allowed. A manager can set a credit limit.`);
  const available = c.creditLimitCents - c.balanceCents;
  if (amountCents > available) {
    throw refuse(available <= 0
      ? `${c.name} is at their credit limit (owes ${kes(c.balanceCents)} of ${kes(c.creditLimitCents)})`
      : `${c.name} can take only ${kes(available)} more on account (owes ${kes(c.balanceCents)} of ${kes(c.creditLimitCents)})`);
  }
  return c;
}