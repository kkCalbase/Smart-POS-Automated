import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { customerLedger, mpesaRequests, salePayments, sales, type Tx } from "@kyapta/db";

export async function claimPromptPayment(
  tx: Tx,
  p: { requestId: string; branchId: string; amountCents: number },
): Promise<string | null> {
  const [r] = await tx.select().from(mpesaRequests).where(eq(mpesaRequests.id, p.requestId)).for("update");
  if (!r) throw new NotFoundException("M-Pesa payment not found");
  if (r.branchId !== p.branchId) throw new BadRequestException("This M-Pesa payment was made at another branch");
  if (r.status === "PENDING") throw new BadRequestException("The customer has not paid yet");
  if (r.status === "FAILED") throw new BadRequestException("This M-Pesa request did not go through");
  if (r.amountCents !== p.amountCents) {
    throw new BadRequestException({
      message: `This M-Pesa payment was for KES ${(r.amountCents / 100).toFixed(2)}, not KES ${(p.amountCents / 100).toFixed(2)}`,
      issues: [{ path: "payments", message: "The amount does not match the M-Pesa payment" }],
    });
  }
  const [used] = await tx.select({ id: salePayments.id }).from(salePayments).where(eq(salePayments.mpesaRequestId, r.id));
  if (used) throw new ConflictException("This M-Pesa payment is already on another sale");
  const [paidDebt] = await tx.select({ id: customerLedger.id }).from(customerLedger).where(eq(customerLedger.mpesaRequestId, r.id));
  if (paidDebt) throw new ConflictException("This M-Pesa payment has already been used to pay a customer's account");
  return r.receiptNumber;
}
export async function refuseCodeFromPrompt(tx: Tx, reference: string): Promise<void> {
  const [r] = await tx.select({
    id: mpesaRequests.id,
    used: sql<boolean>`(exists (select 1 from sale_payments p where p.mpesa_request_id = mpesa_requests.id)
      or exists (select 1 from customer_ledger l where l.mpesa_request_id = mpesa_requests.id))`,
  }).from(mpesaRequests).where(and(eq(mpesaRequests.receiptNumber, reference)));
  if (!r) return;
  throw new ConflictException({
    message: r.used
      ? "This M-Pesa code has already been used on another sale"
      : "This M-Pesa code came in from a payment prompt. Pick it under \"Paid by M-Pesa, not on a sale yet\" instead.",
    issues: [{ path: "payments", message: "Check the M-Pesa code on the customer's message" }],
  });
}

/**
 * One M-Pesa code pays for one thing. Each table refuses a code twice by itself; this
 * stops the same code paying for a sale and for a customer's account as well.
 */
export async function refuseCodeUsedElsewhere(tx: Tx, reference: string, usingFor: "sale" | "account") {
  const conflict = (message: string) => new ConflictException({
    message, issues: [{ path: usingFor === "sale" ? "payments" : "reference", message: "Check the M-Pesa code on the customer's message" }],
  });
  if (usingFor === "sale") {
    const [l] = await tx.select({ number: customerLedger.number }).from(customerLedger)
      .where(and(eq(customerLedger.method, "MPESA"), eq(customerLedger.reference, reference)));
    if (l) throw conflict(`This M-Pesa code was already used for customer payment ${l.number}`);
  } else {
    const [p] = await tx.select({ number: sales.number }).from(salePayments).innerJoin(sales, eq(sales.id, salePayments.saleId))
      .where(and(eq(salePayments.method, "MPESA"), eq(salePayments.reference, reference)));
    if (p) throw conflict(`This M-Pesa code was already used on sale ${p.number}`);
    const [l] = await tx.select({ number: customerLedger.number }).from(customerLedger)
      .where(and(eq(customerLedger.method, "MPESA"), eq(customerLedger.reference, reference)));
    if (l) throw conflict(`This M-Pesa code was already used for customer payment ${l.number}`);
  }
  await refuseCodeFromPrompt(tx, reference);
}